import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { createDispatcher } from '../src/dispatch/worker.js';
import { keys, redis } from '../src/redis.js';
import { act, auth, createActors, firstOffer, makeApp, offersOf, ping, placeOrder, readyOrder, somewhere, until } from './helpers.js';

let app: FastifyInstance;
const dispatcher = createDispatcher(() => {});

beforeAll(async () => {
  app = await makeApp();
  dispatcher.start();
});
afterAll(async () => {
  await dispatcher.stop();
  await app.close();
});

describe('failures stay contained', () => {
  it('survives the database closing an idle connection', async () => {
    const [idle, killer] = await Promise.all([pool.connect(), pool.connect()]);
    const { rows } = await idle.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    idle.release();
    await killer.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
    killer.release();
    // Without an error listener on the pool this would crash the process.
    await new Promise((r) => setTimeout(r, 200));
    expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
  });

  it('keeps dispatching when one order cannot be processed', async () => {
    const a = await createActors(app, { riders: 1, restaurants: 2 }, somewhere());
    // Redis GEO rejects latitudes above 85.05, so searching for this order's rider always fails.
    await pool.query('UPDATE users SET lat = 89 WHERE id = $1', [a.restaurants[1].id]);
    const broken = await readyOrder(app, a, 1);
    const failed = await until(async () => {
      const { rows } = await pool.query('SELECT last_error FROM dispatch_jobs WHERE order_id = $1', [broken]);
      return rows[0]?.last_error as string | undefined;
    }, 4000);
    expect(failed).not.toBe('NO_RIDER_AVAILABLE');
    const good = await readyOrder(app, a, 0);
    expect((await firstOffer(app, a.riders[0])).order_id).toBe(good);
    await pool.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [broken]);
  });

  it('declining an order while another is being batched with it does not deadlock', async () => {
    const at = somewhere();
    const a = await createActors(app, { riders: 1 }, at);
    const [rider] = a.riders;
    await pool.query('UPDATE users SET lat = $2, lng = $3 WHERE id = ANY($1)', [[a.restaurants[0].id, a.customers[0].id], at.lat, at.lng]);
    await readyOrder(app, a);
    const first = await firstOffer(app, rider);

    // Hold the rider's row, so dispatch and decline queue up behind it in the worst order.
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE', [rider.id]);
    const waiting = (n: number) => until(async () => {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE riders SET active_load%'`,
      );
      return rows[0].n >= n;
    });
    const second = await readyOrder(app, a);
    await waiting(1); // dispatch of the second order wants to reserve the rider
    const declined = act(app, rider, first.offer_id, 'decline');
    await waiting(2); // the decline has locked the first order and wants to free the rider
    await blocker.query('COMMIT');
    blocker.release();

    expect((await declined).statusCode).toBe(200);
    const { rows } = await pool.query(
      `SELECT f.batched_with, j.last_error FROM orders o LEFT JOIN offers f ON f.order_id = o.id
       LEFT JOIN dispatch_jobs j ON j.order_id = o.id WHERE o.id = $1`,
      [second],
    );
    expect(rows).toEqual([{ batched_with: first.order_id, last_error: null }]);
  });

  it('answers malformed URLs in the standard error format', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/orders/%zz' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });

  it('creates actors next to the date line', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 20, near: { lat: 10, lng: 180 } } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects positions the rider search does not support', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 1, near: { lat: 89, lng: 0 } } });
    expect(res.statusCode).toBe(400);
  });

  it('answers 400, not 500, for values the database cannot store', async () => {
    const a = await createActors(app);
    const order = (items: object[]) =>
      app.inject({
        method: 'POST', url: '/api/orders',
        headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
        payload: { restaurant_id: a.restaurants[0].id, items },
      });
    const huge = await order(Array.from({ length: 50 }, () => ({ name: 'x', qty: 100, price: 100_000 })));
    const nul = await order([{ name: 'a\u0000b', qty: 1, price: 1 }]);
    for (const res of [huge, nul]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('unusual clients', () => {
  it('creates every order when one customer sends many at once', async () => {
    const a = await createActors(app, {}, somewhere());
    const keysUsed = Array.from({ length: 40 }, () => randomUUID());
    // Each request is sent twice, as an impatient client would.
    const sent = await Promise.all([...keysUsed, ...keysUsed].map((k) => placeOrder(app, a, k)));
    expect(sent.filter((r) => r.statusCode === 201)).toHaveLength(40);
    expect(sent.filter((r) => r.statusCode === 200)).toHaveLength(40);
    expect(new Set(sent.map((r) => r.json().id)).size).toBe(40);
  });

  it('gives riders who stop pinging no offers, until they ping again', async () => {
    const at = somewhere();
    const a = await createActors(app, { riders: 1 }, at);
    const [rider] = a.riders;
    await redis.zadd(keys.riderLastSeen, Date.now() - 61_000, rider.id); // silent for 61 s
    await readyOrder(app, a);
    await new Promise((r) => setTimeout(r, 1000));
    expect(await offersOf(app, rider)).toEqual([]);
    await ping(app, rider, at);
    const offer = await firstOffer(app, rider);
    expect((await act(app, rider, offer.offer_id, 'accept')).statusCode).toBe(200);
  });

  it('accepts an offer once when the rider taps many times', async () => {
    const a = await createActors(app, { riders: 1 }, somewhere());
    const [rider] = a.riders;
    await readyOrder(app, a);
    const offer = await firstOffer(app, rider);
    const codes = (await Promise.all(Array.from({ length: 10 }, () => act(app, rider, offer.offer_id, 'accept')))).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([200, ...Array(9).fill(409)]);
  });
});
