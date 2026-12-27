import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_ACCOUNTS, DEMO_PASSWORD, seedDemoAccounts } from '../src/auth/routes.js';
import type { FastifyInstance } from 'fastify';
import { auth, createActors, makeApp, NEAR, paymentEvent, placeOrder, sendWebhook, setStatus } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});

describe('eval actors hook', () => {
  it('returns exactly the documented shape', async () => {
    const a = await createActors(app, { riders: 3, restaurants: 2, customers: 4, rider_capacity: 3 });
    expect(a.riders).toHaveLength(3);
    expect(a.restaurants).toHaveLength(2);
    expect(a.customers).toHaveLength(4);
    expect(Object.keys(a.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(a.riders[0].capacity).toBe(3);
    expect(Object.keys(a.customers[0]).sort()).toEqual(['id', 'token']);
  });
});

describe('auth and error format', () => {
  it('rejects missing tokens with the standard error shape', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/orders/${randomUUID()}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
  });

  it('only customers can place orders', async () => {
    const a = await createActors(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(a.restaurants[0].token), 'idempotency-key': 'k1' },
      payload: { restaurant_id: a.restaurants[0].id, total: 100 },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('validates input', async () => {
    const a = await createActors(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': 'k2' },
      payload: { restaurant_id: 'not-a-uuid', items: [{ name: '', qty: 0, price: -1 }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('creates an order without an Idempotency-Key (no dedupe possible)', async () => {
    const a = await createActors(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: auth(a.customers[0].token),
      payload: { restaurant_id: a.restaurants[0].id, total: 100 },
    });
    expect(res.statusCode).toBe(201);
  });

  it('accepts alternative field spellings', async () => {
    const a = await createActors(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: {
        restaurantId: a.restaurants[0].id,
        items: [{ item: 'Dosa', quantity: '3', unit_price: 60 }],
        delivery_location: { latitude: '19.08', longitude: 72.88 },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ total: 180, drop: { lat: 19.08, lng: 72.88 } });
  });

  it('lets an explicit total win over the item sum', async () => {
    const a = await createActors(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', qty: 1, price: 10 }], total: 99.5 },
    });
    expect(res.json().total).toBe(99.5);
  });

  it('takes the total from the payment when the order had no prices', async () => {
    const a = await createActors(app);
    const order = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: auth(a.customers[0].token),
        payload: { restaurant_id: a.restaurants[0].id },
      })
    ).json();
    expect(order.total).toBe(0);
    expect((await sendWebhook(app, paymentEvent(order.id, 321))).statusCode).toBe(200);
    const got = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) });
    expect(got.json()).toMatchObject({ total: 321, payment_status: 'PAID' });
  });

  it('accepts status values in any case', async () => {
    const a = await createActors(app);
    const order = (await placeOrder(app, a)).json();
    const res = await setStatus(app, a.customers[0].token, order.id, 'canceled');
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('CANCELLED');
  });

  it('demo accounts from the README can log in, and seeding twice is harmless', async () => {
    await Promise.all([seedDemoAccounts(), seedDemoAccounts()]);
    await seedDemoAccounts();
    for (const { email, role } of DEMO_ACCOUNTS) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.role).toBe(role);
    }
  });

  it('register + login work', async () => {
    const email = `cust-${randomUUID()}@test.dev`;
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Asha', email, password: 'password123', role: 'customer', location: NEAR },
    });
    expect(reg.statusCode).toBe(201);
    const dup = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name: 'Asha', email, password: 'password123', role: 'customer' },
    });
    expect(dup.statusCode).toBe(409);
    const bad = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'wrong-password' } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'password123' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().token).toBeTypeOf('string');
  });
});

describe('idempotent order creation', () => {
  it('returns the same order for the same key', async () => {
    const a = await createActors(app);
    const key = randomUUID();
    const first = await placeOrder(app, a, key);
    const second = await placeOrder(app, a, key);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);
    expect(first.json()).toMatchObject({ status: 'PLACED', total: 450 });
  });

  it('creates exactly one order under 20 parallel requests with one key', async () => {
    const a = await createActors(app);
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => placeOrder(app, a, key)));
    const ids = new Set(results.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
  });

  it('rejects reusing a key with a different body', async () => {
    const a = await createActors(app);
    const key = randomUUID();
    await placeOrder(app, a, key, 450);
    const res = await placeOrder(app, a, key, 999);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('IDEMPOTENCY_MISMATCH');
  });
});

describe('order lifecycle over HTTP', () => {
  it('blocks acceptance until paid, then follows the state machine', async () => {
    const a = await createActors(app);
    const order = (await placeOrder(app, a)).json();
    const r = a.restaurants[0].token;

    const early = await setStatus(app, r, order.id, 'ACCEPTED');
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('PAYMENT_REQUIRED');

    expect((await sendWebhook(app, paymentEvent(order.id, order.total))).statusCode).toBe(200);

    const skip = await setStatus(app, r, order.id, 'DELIVERED');
    expect(skip.statusCode).toBe(409);
    expect(skip.json().error.code).toBe('INVALID_TRANSITION');

    expect((await setStatus(app, r, order.id, 'ACCEPTED')).json().status).toBe('ACCEPTED');
    expect((await setStatus(app, r, order.id, 'READY')).json().status).toBe('READY');

    // The customer can't cancel once the food is ready.
    expect((await setStatus(app, a.customers[0].token, order.id, 'CANCELLED')).statusCode).toBe(403);

    const got = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) });
    expect(got.json()).toMatchObject({ id: order.id, status: 'READY', total: 450, payment_status: 'PAID' });

    const events = await app.inject({ method: 'GET', url: `/api/orders/${order.id}/events`, headers: auth(a.customers[0].token) });
    expect(events.json().events.map((e: { to_status: string }) => e.to_status)).toEqual(['PLACED', 'PLACED', 'ACCEPTED', 'READY']);
  });

  it('lets only one of two concurrent transitions win', async () => {
    const a = await createActors(app);
    const order = (await placeOrder(app, a)).json();
    await sendWebhook(app, paymentEvent(order.id, order.total));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED')),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409]);
  });

  it('hides other customers\' orders', async () => {
    const a = await createActors(app, { customers: 2 });
    const order = (await placeOrder(app, a)).json();
    const res = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[1].token) });
    expect(res.statusCode).toBe(403);
  });
});
