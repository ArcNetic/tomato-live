import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, createActors, makeApp, paymentEvent, placeOrder, sendWebhook } from './helpers.js';
import { verifySignature, computeSignature } from '../src/payments/signature.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});

async function newOrder() {
  const a = await createActors(app);
  const order = (await placeOrder(app, a)).json();
  return { a, order };
}

async function paymentStatus(orderId: string, token: string) {
  const res = await app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: auth(token) });
  return res.json().payment_status;
}

describe('signature verification (unit)', () => {
  const body = Buffer.from('{"id":"evt_1"}');
  const now = 1_800_000_000;
  const good = `t=${now},v1=${computeSignature('s3cret', now, body)}`;

  it('accepts a valid signature', () => {
    expect(() => verifySignature(good, body, 's3cret', 300, now)).not.toThrow();
  });
  it('rejects a wrong secret, a tampered body, a stale timestamp and junk headers', () => {
    expect(() => verifySignature(good, body, 'other', 300, now)).toThrow(/does not match/);
    expect(() => verifySignature(good, Buffer.from('{"id":"evt_2"}'), 's3cret', 300, now)).toThrow(/does not match/);
    expect(() => verifySignature(good, body, 's3cret', 300, now + 301)).toThrow(/window/);
    expect(() => verifySignature('garbage', body, 's3cret', 300, now)).toThrow(/Malformed/);
    expect(() => verifySignature(undefined, body, 's3cret', 300, now)).toThrow(/Missing/);
    expect(() => verifySignature(`t=${now},v1=zz`, body, 's3cret', 300, now)).toThrow(/does not match/);
  });
});

describe('payment webhook', () => {
  it('marks the order PAID on a valid signed event', async () => {
    const { a, order } = await newOrder();
    const res = await sendWebhook(app, paymentEvent(order.id, order.total));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ received: true, payment_status: 'PAID', status: 'PLACED' });
    expect(await paymentStatus(order.id, a.customers[0].token)).toBe('PAID');
  });

  it('rejects a forged signature', async () => {
    const { a, order } = await newOrder();
    const res = await sendWebhook(app, paymentEvent(order.id, order.total), { secret: 'whsec_wrong' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_SIGNATURE');
    expect(await paymentStatus(order.id, a.customers[0].token)).toBe('PENDING');
  });

  it('rejects a tampered body', async () => {
    const { order } = await newOrder();
    const evt = paymentEvent(order.id, order.total);
    const tampered = JSON.stringify({ ...evt, data: { ...evt.data, amount: 1 } });
    const res = await sendWebhook(app, evt, { rawOverride: tampered });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a stale (replayed) timestamp', async () => {
    const { order } = await newOrder();
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await sendWebhook(app, paymentEvent(order.id, order.total), { t: old });
    expect(res.statusCode).toBe(401);
  });

  it('processes a replayed event id only once', async () => {
    const { order } = await newOrder();
    const evt = paymentEvent(order.id, order.total);
    const first = await sendWebhook(app, evt);
    const again = await sendWebhook(app, evt);
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('DUPLICATE_EVENT');
  });

  it('handles 10 parallel deliveries of one event exactly once', async () => {
    const { order } = await newOrder();
    const evt = paymentEvent(order.id, order.total);
    const results = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(app, evt)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(9);
  });

  it('rejects a wrong amount without recording the event', async () => {
    const { order } = await newOrder();
    const id = `evt_${randomUUID()}`;
    const wrong = await sendWebhook(app, paymentEvent(order.id, 1, id));
    expect(wrong.statusCode).toBe(422);
    const right = await sendWebhook(app, paymentEvent(order.id, order.total, id));
    expect(right.statusCode).toBe(200);
  });

  it('returns 404 for an unknown order', async () => {
    const res = await sendWebhook(app, paymentEvent(randomUUID(), 10));
    expect(res.statusCode).toBe(404);
  });
});
