import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { signatureHeader } from '../src/payments/signature.js';

export const SECRET = 'whsec_aiopen_r2_test';
export const NEAR = { lat: 19.076, lng: 72.8777 }; // Mumbai

export async function makeApp() {
  const app = await buildApp();
  await app.ready();
  return app;
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

export interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function createActors(
  app: FastifyInstance,
  counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number } = {},
  near = NEAR,
): Promise<Actors> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 0, restaurants: 1, customers: 1, rider_capacity: 2, ...counts, near },
  });
  if (res.statusCode !== 200) throw new Error(`eval actors failed: ${res.body}`);
  return res.json();
}

export async function placeOrder(app: FastifyInstance, a: Actors, key = randomUUID(), total = 450) {
  return app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(a.customers[0].token), 'idempotency-key': key },
    payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Paneer roll', qty: 2, price: total / 2 }] },
  });
}

export function sendWebhook(
  app: FastifyInstance,
  event: unknown,
  opts: { secret?: string; t?: number; rawOverride?: string } = {},
) {
  const raw = JSON.stringify(event);
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': signatureHeader(opts.secret ?? SECRET, raw, opts.t),
    },
    payload: opts.rawOverride ?? raw,
  });
}

export const paymentEvent = (orderId: string, amount: number, id = `evt_${randomUUID()}`) => ({
  id,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount },
});

export function setStatus(app: FastifyInstance, token: string, orderId: string, status: string, reason?: string) {
  return app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/status`,
    headers: auth(token),
    payload: reason ? { status, reason } : { status },
  });
}
