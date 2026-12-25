import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { preferBatching, surgeLevel, type Candidate } from '../src/dispatch/strategy.js';
import { createDispatcher } from '../src/dispatch/worker.js';
import { wakeDispatcher } from '../src/lib/events.js';
import type { Point } from '../src/lib/geo.js';
import { act, auth, createActors, firstOffer, makeApp, offersOf, ping, readyOrder, somewhere, until } from './helpers.js';

const at = (northKm: number, eastKm = 0, from: Point = { lat: 0, lng: 0 }): Point => ({
  lat: from.lat + northKm / 111.2,
  lng: from.lng + eastKm / (111.2 * Math.cos((from.lat * Math.PI) / 180)),
});

describe('batching rules', () => {
  const order = { pickup: at(0), drop: at(3) };
  const idle: Candidate = { riderId: 'idle', distanceKm: 0.5 };
  const holder = (distanceKm: number, drop: Point, pickup = at(0.2)): Candidate => ({
    riderId: 'holder', distanceKm, holding: { orderId: 'A', pickup, drop },
  });
  const first = (c: Candidate[], surge = false) => preferBatching(c, order, surge)[0];

  it('prefers a rider already collecting an order on the same route', () => {
    expect(first([idle, holder(1.2, at(3.5))])).toMatchObject({ riderId: 'holder', batchedWith: 'A' });
    expect(first([idle, holder(1.2, at(1.5, 0.3))])).toMatchObject({ riderId: 'holder' }); // on the way
  });
  it('keeps the nearest rider when batching would be a bad trade', () => {
    expect(first([idle, holder(1.2, at(-3))])).toMatchObject({ riderId: 'idle' }); // opposite direction
    expect(first([idle, holder(1.2, at(3), at(2))])).toMatchObject({ riderId: 'idle' }); // restaurants too far apart
    expect(first([idle, holder(2, at(3))])).toMatchObject({ riderId: 'idle' }); // rider too far away
    expect(first([idle, holder(2, at(3))], true)).toMatchObject({ riderId: 'holder' }); // fine during a surge
  });
});

it('surge level follows waiting orders per free slot', () => {
  expect(surgeLevel(2, 0)).toEqual({ surge: false, multiplier: 1 });
  expect(surgeLevel(10, 10)).toEqual({ surge: false, multiplier: 1 });
  expect(surgeLevel(15, 10)).toEqual({ surge: true, multiplier: 1.2 });
  expect(surgeLevel(50, 5)).toEqual({ surge: true, multiplier: 2 });
});

describe('batching and surge in dispatch', () => {
  let app: FastifyInstance;
  let dispatcher = createDispatcher();
  beforeAll(async () => {
    app = await makeApp();
  });
  afterEach(() => dispatcher.stop());
  afterAll(() => app.close());

  it('gives two orders on one route to one rider, and unrelated ones to the nearest', async () => {
    dispatcher = createDispatcher();
    dispatcher.start();
    const a = await createActors(app, { riders: 2 }, somewhere());
    const [r1, r2] = a.riders;
    const pickup = (await pool.query('SELECT lat, lng FROM users WHERE id = $1', [a.restaurants[0].id])).rows[0] as Point;
    await ping(app, r1, at(0.3, 0, pickup));
    await ping(app, r2, at(1, 0, pickup));
    const orderA = await readyOrder(app, a);
    const offerA = await firstOffer(app, r1);
    await act(app, r1, offerA.offer_id, 'accept');

    // r2 is now the nearest, but r1 already collects from this restaurant for the same customer.
    await ping(app, r1, at(0.8, 0, pickup));
    await ping(app, r2, at(0.2, 0, pickup));
    const orderB = await readyOrder(app, a);
    const offerB = await firstOffer(app, r1);
    expect(offerB.order_id).toBe(orderB);
    const accepted = (await act(app, r1, offerB.offer_id, 'accept')).json();
    expect(accepted.order).toMatchObject({ rider_id: r1.id, batched_with_order_id: orderA });

    // r1 is full, so a third order goes to r2, unbatched.
    const orderC = await readyOrder(app, a);
    const offerC = await firstOffer(app, r2);
    expect(offerC.order_id).toBe(orderC);
    expect((await act(app, r2, offerC.offer_id, 'accept')).json().order.batched_with_order_id).toBeNull();
  });

  it('does not batch back to a rider who let the offer time out', async () => {
    dispatcher = createDispatcher();
    dispatcher.start();
    const a = await createActors(app, { riders: 2 }, somewhere());
    const [r1, r2] = a.riders;
    const pickup = (await pool.query('SELECT lat, lng FROM users WHERE id = $1', [a.restaurants[0].id])).rows[0] as Point;
    await ping(app, r1, at(0.3, 0, pickup));
    await ping(app, r2, at(1, 0, pickup));
    await readyOrder(app, a);
    await act(app, r1, (await firstOffer(app, r1)).offer_id, 'accept');
    const orderB = await readyOrder(app, a);
    const offerB = await firstOffer(app, r1);
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offerB.offer_id]);
    wakeDispatcher();
    expect((await firstOffer(app, r2)).order_id).toBe(orderB);
  });

  it('in a surge, asks riders beyond the normal radius at once', async () => {
    const a = await createActors(app, { riders: 2 }, somewhere());
    const pickup = (await pool.query('SELECT lat, lng FROM users WHERE id = $1', [a.restaurants[0].id])).rows[0] as Point;
    await ping(app, a.riders[0], at(10, 0, pickup)); // outside 5 km, inside 12 km
    await ping(app, a.riders[1], at(11, 0, pickup));
    for (let i = 0; i < 4; i++) await readyOrder(app, a);

    const surge = (await app.inject({ method: 'GET', url: `/api/surge?lat=${pickup.lat}&lng=${pickup.lng}`, headers: auth(a.customers[0].token) })).json();
    expect(surge).toEqual({ surge: true, multiplier: 2, waiting_orders: 4, free_slots: 0 });

    dispatcher = createDispatcher();
    dispatcher.start();
    await until(async () => (await offersOf(app, a.riders[0])).length + (await offersOf(app, a.riders[1])).length === 4);
    const { rows } = await pool.query(
      `SELECT f.surge_multiplier FROM offers f WHERE f.rider_id = ANY($1)`, [a.riders.map((r) => r.id)]);
    expect(rows.map((r) => r.surge_multiplier)).toEqual([2, 2, 2, 2]);
  });
});
