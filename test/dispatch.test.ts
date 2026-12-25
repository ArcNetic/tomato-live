import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { createDispatcher } from '../src/dispatch/worker.js';
import { wakeDispatcher } from '../src/lib/events.js';
import type { Point } from '../src/lib/geo.js';
import { keys, redis } from '../src/redis.js';
import { nearestRiders } from '../src/riders/location.js';
import { auth, createActors, makeApp, paymentEvent, placeOrder, sendWebhook, setStatus, type Actors } from './helpers.js';

let app: FastifyInstance;
let dispatchers: ReturnType<typeof createDispatcher>[] = [];

beforeAll(async () => {
  app = await makeApp();
  // Leftovers from other test files would only slow the worker down.
  await pool.query('DELETE FROM dispatch_jobs');
});
afterEach(async () => {
  await Promise.all(dispatchers.map((d) => d.stop()));
  dispatchers = [];
});
afterAll(async () => {
  await app.close();
});

/** Two workers at once by default, so every test also covers parallel dispatch. */
function startDispatchers(n = 2) {
  dispatchers = Array.from({ length: n }, () => createDispatcher());
  dispatchers.forEach((d) => d.start());
}

/** Each test gets its own part of the world, so riders of other tests are never in range. */
const somewhere = (): Point => ({ lat: Math.random() * 120 - 60, lng: Math.random() * 340 - 170 });

async function readyOrder(a: Actors, restaurant = 0) {
  const scoped = { ...a, restaurants: [a.restaurants[restaurant]] };
  const order = (await placeOrder(app, scoped)).json();
  await sendWebhook(app, paymentEvent(order.id, order.total));
  await setStatus(app, scoped.restaurants[0].token, order.id, 'ACCEPTED');
  const res = await setStatus(app, scoped.restaurants[0].token, order.id, 'READY');
  expect(res.statusCode).toBe(200);
  return order.id as string;
}

type Rider = Actors['riders'][number];
const ping = (r: Rider, p: unknown, token = r.token) =>
  app.inject({ method: 'POST', url: `/api/riders/${r.id}/location`, headers: auth(token), payload: p as object });
const offersOf = async (r: Rider) =>
  (await app.inject({ method: 'GET', url: `/api/riders/${r.id}/offers`, headers: auth(r.token) })).json().offers as {
    offer_id: string;
    order_id: string;
  }[];
const act = (r: Rider, offerId: string, action: 'accept' | 'decline') =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${r.id}/offers/${offerId}/${action}`,
    headers: { ...auth(r.token), 'content-type': 'application/json' },
  });

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const firstOffer = (r: Rider) => until(async () => (await offersOf(r))[0]);
const load = async (riderId: string) =>
  (await pool.query('SELECT active_load FROM riders WHERE user_id = $1', [riderId])).rows[0].active_load as number;
const offersFor = async (orderId: string) =>
  (await pool.query('SELECT * FROM offers WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
/** Make a pending offer 31 seconds old without waiting. */
const ageOffer = (offerId: string) =>
  pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offerId]);
const north = (p: Point, km: number): Point => ({ lat: p.lat + km / 111.2, lng: p.lng });
const pickupOf = async (restaurantId: string): Promise<Point> =>
  (await pool.query('SELECT lat, lng FROM users WHERE id = $1', [restaurantId])).rows[0];

describe('rider locations', () => {
  it('finds online riders nearest first and drops riders silent for 60 s', async () => {
    const at = somewhere();
    const [near, mid, far] = (await createActors(app, { riders: 3 }, at)).riders;
    await ping(far, north(at, 4));
    await ping(near, north(at, 1));
    await ping(mid, { latitude: String(north(at, 2).lat), longitude: at.lng }); // alias spelling
    expect((await nearestRiders(at, 5)).map((r) => r.id)).toEqual([near.id, mid.id, far.id]);
    expect((await nearestRiders(at, 3)).map((r) => r.id)).toEqual([near.id, mid.id]);

    // Pretend `near` last pinged 61 seconds ago.
    const old = Date.now() - 61_000;
    await redis.zadd(keys.riderLastSeen, old, near.id);
    await redis.hset(keys.riderLastPing, near.id, JSON.stringify({ ...at, at: old }));
    expect((await nearestRiders(at, 3)).map((r) => r.id)).toEqual([mid.id]);
    const state = await app.inject({ method: 'GET', url: `/api/riders/${near.id}`, headers: auth(near.token) });
    expect(state.json()).toMatchObject({ online: false, capacity: 2, active_load: 0 });

    // One ping brings the rider back.
    await ping(near, north(at, 1));
    expect((await nearestRiders(at, 3)).map((r) => r.id)).toEqual([near.id, mid.id]);
  });

  it('rejects bad coordinates, other riders and other roles', async () => {
    const a = await createActors(app, { riders: 2 }, somewhere());
    expect((await ping(a.riders[0], { lat: 91, lng: 0 })).statusCode).toBe(400);
    expect((await ping(a.riders[0], { lat: 10 })).statusCode).toBe(400);
    expect((await ping(a.riders[0], { lat: 10, lng: 10 }, a.riders[1].token)).statusCode).toBe(403);
    expect((await ping(a.riders[0], { lat: 10, lng: 10 }, a.customers[0].token)).statusCode).toBe(403);
  });
});

describe('dispatch', () => {
  it('offers a READY order to the nearest rider, who accepts and delivers it', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 3 }, somewhere());
    const pickup = await pickupOf(a.restaurants[0].id);
    const [r1, r2, r3] = a.riders;
    await Promise.all([ping(r1, north(pickup, 3)), ping(r2, north(pickup, 0.5)), ping(r3, north(pickup, 2))]);
    const orderId = await readyOrder(a);

    const offer = await firstOffer(r2);
    expect(offer).toEqual({ offer_id: expect.any(String), order_id: orderId });
    expect(await offersOf(r1)).toEqual([]);
    expect((await act(r1, offer.offer_id, 'accept')).statusCode).toBe(404); // not r1's offer

    const ok = await act(r2, offer.offer_id, 'accept');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().order).toMatchObject({ id: orderId, rider_id: r2.id, status: 'READY' });
    expect(await load(r2.id)).toBe(1);

    expect((await setStatus(app, r1.token, orderId, 'PICKED_UP')).statusCode).toBe(403);
    expect((await setStatus(app, r2.token, orderId, 'PICKED_UP')).json().status).toBe('PICKED_UP');
    expect((await setStatus(app, r2.token, orderId, 'DELIVERED')).json().status).toBe('DELIVERED');
    expect(await load(r2.id)).toBe(0);
  });

  it('moves to the next rider on timeout, and a late accept gets 409', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 2 }, somewhere());
    const pickup = await pickupOf(a.restaurants[0].id);
    const [first, second] = a.riders;
    await Promise.all([ping(first, north(pickup, 0.5)), ping(second, north(pickup, 2))]);
    const orderId = await readyOrder(a);
    const offer = await firstOffer(first);

    // Late, but before the worker has swept the offer.
    await ageOffer(offer.offer_id);
    const late = await act(first, offer.offer_id, 'accept');
    expect([late.statusCode, late.json().error.code]).toEqual([409, 'OFFER_EXPIRED']);

    wakeDispatcher();
    const next = await firstOffer(second);
    expect(next.order_id).toBe(orderId);
    expect(await load(first.id)).toBe(0);

    // Late, after the order moved on.
    const later = await act(first, offer.offer_id, 'accept');
    expect([later.statusCode, later.json().error.code]).toEqual([409, 'OFFER_EXPIRED']);
    expect((await act(second, next.offer_id, 'accept')).json().order.rider_id).toBe(second.id);
  });

  it('expires offers by itself when nobody wakes it', async () => {
    startDispatchers(1);
    const a = await createActors(app, { riders: 2 }, somewhere());
    const orderId = await readyOrder(a);
    const [o] = await until(async () => {
      const rows = await offersFor(orderId);
      return rows.length ? rows : undefined;
    });
    const ttl = o.expires_at.getTime() - o.created_at.getTime();
    expect(ttl).toBeGreaterThan(29_900);
    expect(ttl).toBeLessThan(30_500);

    // Restart recovery: age the offer while no worker is running.
    await dispatchers[0].stop();
    await pool.query(`UPDATE offers SET expires_at = clock_timestamp() + interval '700 milliseconds' WHERE id = $1`, [o.id]);
    startDispatchers(1);
    const rows = await until(async () => {
      const r = await offersFor(orderId);
      return r.length === 2 ? r : undefined;
    });
    expect(rows[0].status).toBe('EXPIRED');
    expect(rows[1].status).toBe('PENDING');
    expect(rows[1].rider_id).not.toBe(rows[0].rider_id);
  });

  it('moves on immediately after a decline and never asks that rider again', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 1 }, somewhere());
    const orderId = await readyOrder(a);
    const offer = await firstOffer(a.riders[0]);
    expect((await act(a.riders[0], offer.offer_id, 'decline')).statusCode).toBe(200);
    await until(async () => (await pool.query('SELECT 1 FROM dispatch_jobs WHERE order_id = $1 AND attempts > 0', [orderId])).rowCount);
    expect(await offersOf(a.riders[0])).toEqual([]);
    expect(await load(a.riders[0].id)).toBe(0);
  });

  it('waits when nobody is online and dispatches as soon as a rider pings', async () => {
    startDispatchers();
    const at = somewhere();
    const a = await createActors(app, { riders: 1 }, at);
    await redis.zrem(keys.riderLastSeen, a.riders[0].id);
    await redis.zrem(keys.riderGeo, a.riders[0].id);
    const orderId = await readyOrder(a);
    await until(async () => (await pool.query('SELECT 1 FROM dispatch_jobs WHERE order_id = $1 AND attempts > 0', [orderId])).rowCount);
    await ping(a.riders[0], at);
    expect((await firstOffer(a.riders[0])).order_id).toBe(orderId);
  });

  it('cancelling a READY order withdraws the offer and frees the rider', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 1 }, somewhere());
    const orderId = await readyOrder(a);
    const offer = await firstOffer(a.riders[0]);
    expect(await load(a.riders[0].id)).toBe(1);
    expect((await setStatus(app, a.restaurants[0].token, orderId, 'CANCELLED')).statusCode).toBe(200);
    expect(await load(a.riders[0].id)).toBe(0);
    expect((await act(a.riders[0], offer.offer_id, 'accept')).json().error.code).toBe('OFFER_CANCELLED');
  });
});

describe('dispatch races', () => {
  it('50 parallel accepts of one offer: exactly one wins', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 1 }, somewhere());
    await readyOrder(a);
    const offer = await firstOffer(a.riders[0]);
    const res = await Promise.all(Array.from({ length: 50 }, () => act(a.riders[0], offer.offer_id, 'accept')));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(49);
    expect(await load(a.riders[0].id)).toBe(1);
  });

  it('accept racing cancel and expiry never leaves a mixed state', async () => {
    startDispatchers();
    const a = await createActors(app, { riders: 6, restaurants: 1, customers: 1, rider_capacity: 5 }, somewhere());
    const orders = await Promise.all(Array.from({ length: 20 }, () => readyOrder(a)));
    const live = await until(async () => {
      const { rows } = await pool.query(`SELECT id, order_id, rider_id FROM offers WHERE order_id = ANY($1) AND status = 'PENDING'`, [orders]);
      return rows.length === 20 ? rows : undefined;
    });
    await Promise.all(
      live.flatMap((o, i) => {
        const rider = a.riders.find((r) => r.id === o.rider_id)!;
        const rival = i % 2
          ? setStatus(app, a.restaurants[0].token, o.order_id, 'CANCELLED')
          : ageOffer(o.id).then(() => wakeDispatcher());
        return [act(rider, o.id, 'accept'), rival];
      }),
    );
    await Promise.all(dispatchers.map((d) => d.stop()));

    // Reserved slots must equal live work, for every rider.
    const { rows } = await pool.query(
      `SELECT r.active_load,
              (SELECT count(*)::int FROM offers f JOIN orders o ON o.id = f.order_id
               WHERE f.rider_id = r.user_id AND (f.status = 'PENDING' OR (f.status = 'ACCEPTED' AND o.status = 'READY'))) AS live
       FROM riders r WHERE r.user_id = ANY($1)`,
      [a.riders.map((r) => r.id)],
    );
    for (const r of rows) expect(r.active_load).toBe(r.live);
    const bad = await pool.query(
      `SELECT 1 FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE o.id = ANY($1) AND f.status = 'ACCEPTED' AND o.rider_id IS DISTINCT FROM f.rider_id`,
      [orders],
    );
    expect(bad.rowCount).toBe(0);
  });

  it('3 workers, 40 orders, 10 riders of capacity 2: no double assignment, no overload', async () => {
    startDispatchers(3);
    const a = await createActors(app, { riders: 10, restaurants: 5 }, somewhere());
    const orders = await Promise.all(Array.from({ length: 40 }, (_, i) => readyOrder(a, i % 5)));

    let maxHeld = 0;
    const accepts = new Map<string, number>();
    const deadline = Date.now() + 25_000;
    const allDone = async () =>
      (await pool.query(`SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND status = 'DELIVERED'`, [orders])).rows[0].n === 40;

    await Promise.all(
      a.riders.map(async (r) => {
        while (Date.now() < deadline && !(await allDone())) {
          for (const o of await offersOf(r)) {
            // Accept everything twice at once: the second must never count.
            const both = await Promise.all([act(r, o.offer_id, 'accept'), act(r, o.offer_id, 'accept')]);
            accepts.set(o.order_id, (accepts.get(o.order_id) ?? 0) + both.filter((x) => x.statusCode === 200).length);
          }
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`, [r.id]);
          maxHeld = Math.max(maxHeld, rows.length);
          for (const o of rows) {
            await setStatus(app, r.token, o.id, 'PICKED_UP');
            await setStatus(app, r.token, o.id, 'DELIVERED');
          }
          await new Promise((res) => setTimeout(res, 20));
        }
      }),
    );

    expect(await allDone()).toBe(true);
    expect([...accepts.values()]).toEqual(Array(40).fill(1));
    expect(maxHeld).toBeLessThanOrEqual(2);
    for (const r of a.riders) expect(await load(r.id)).toBe(0);
  });
});
