import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { pool } from '../src/db/pool.js';
import type { OrderRow } from '../src/orders/service.js';
import { analyzeDelay } from '../src/support/delay.js';
import { findInvention } from '../src/support/service.js';
import { auth, createActors, makeApp, paymentEvent, placeOrder, sendWebhook, setStatus, somewhere } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});
afterEach(() => {
  vi.unstubAllGlobals();
  config.GEMINI_API_KEY = '';
});

const ask = (token: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload });

async function cookingOrder() {
  const a = await createActors(app, { customers: 2 }, somewhere());
  const order = (await placeOrder(app, a)).json();
  await sendWebhook(app, paymentEvent(order.id, order.total));
  await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
  return { a, order };
}

/** Replace Gemini with scripted replies; records what it was sent. */
function fakeGemini(...replies: (object[] | number)[]) {
  config.GEMINI_API_KEY = 'test-key';
  const requests: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    requests.push({ url, ...JSON.parse(init.body) });
    const reply = replies.shift() ?? 500;
    if (typeof reply === 'number') return new Response('{}', { status: reply });
    return Response.json({ candidates: [{ content: { role: 'model', parts: reply } }] });
  });
  return requests;
}
const call = (name: string) => ({ functionCall: { name, args: {}, id: `id-${name}` } });

describe('delay classification', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const ago = (min: number) => new Date(now - min * 60_000);
  const base = {
    status: 'ACCEPTED', payment_status: 'PAID', rider_id: null,
    pickup_lat: 19, pickup_lng: 72.8, drop_lat: 19.01, drop_lng: 72.8,
    created_at: ago(10), paid_at: ago(10), accepted_at: ago(9),
    ready_at: null, assigned_at: null, picked_up_at: null, delivered_at: null,
  } as unknown as OrderRow;
  const classify = (o: object, ctx: object = {}, eta = 300) =>
    analyzeDelay({ ...base, ...o } as OrderRow, { missedOffers: 0, riderLastSeen: new Date(now), ...ctx }, { eta_seconds: eta }, now);

  it('finds the stage that caused the delay', () => {
    expect(classify({})).toMatchObject({ reason: 'ON_TIME', is_late: false, minutes_late: 0 });
    expect(classify({ paid_at: null, accepted_at: null, payment_status: 'PENDING', status: 'PLACED' }).reason).toBe('PAYMENT_PENDING');
    expect(classify({ payment_status: 'FAILED', status: 'PLACED' }).reason).toBe('PAYMENT_FAILED');
    expect(classify({ accepted_at: null, status: 'PLACED' }).reason).toBe('RESTAURANT_NOT_ACCEPTED');
    expect(classify({ created_at: ago(51), paid_at: ago(51), accepted_at: ago(50) })).toMatchObject({ reason: 'RESTAURANT_SLOW', is_late: true });
    expect(classify({ status: 'READY', ready_at: ago(5) }).reason).toBe('NO_RIDER_AVAILABLE');
    expect(classify({ status: 'READY', ready_at: ago(5) }, { missedOffers: 3 }).reason).toBe('RIDERS_NOT_RESPONDING');
    const riding = { status: 'PICKED_UP', rider_id: 'r', ready_at: ago(4), assigned_at: ago(3), picked_up_at: ago(2) };
    expect(classify(riding).reason).toBe('ON_TIME');
    expect(classify(riding, { riderLastSeen: ago(3) }).reason).toBe('RIDER_OFFLINE');
    expect(classify({ status: 'DELIVERED', created_at: ago(20), delivered_at: ago(1) }).reason).toBe('ON_TIME');
  });
});

describe('answer check', () => {
  const used = [{ name: 'get_order', result: { status: 'READY', minutes_to_delivery: 17 } }];
  it('accepts grounded answers and rejects invented ones', () => {
    expect(findInvention('Your order is READY and should arrive in 17 minutes.', 'READY', used)).toBeNull();
    expect(findInvention("It's READY but hasn't been picked up or delivered yet.", 'READY', used)).toBeNull();
    expect(findInvention('It is READY. It has not been delivered.', 'READY', used)).toBeNull();
    expect(findInvention('Your order is READY, in 5 minutes.', 'READY', used)).toMatch(/5 min/);
    expect(findInvention('It is READY and the rider is 3.2 km away.', 'READY', used)).toMatch(/3.2 km/);
    expect(findInvention('It is READY and arrives at 5:10 pm.', 'READY', used)).toMatch(/5:10/);
    expect(findInvention('Your order is PICKED_UP.', 'READY', used)).toMatch(/real status/);
    expect(findInvention('READY, and it has been delivered.', 'READY', used)).toMatch(/DELIVERED/);
    expect(findInvention('READY, now out for delivery!', 'READY', used)).toMatch(/PICKED_UP/);
    expect(findInvention('Your order is READY.', 'READY', [])).toMatch(/no tool/);
  });
});

describe('POST /api/support/ask', () => {
  it('answers from real data without a model', async () => {
    const { a, order } = await cookingOrder();
    const res = await ask(a.customers[0].token, { order_id: order.id, question: 'Where is my order?' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      order_id: order.id, order_status: 'ACCEPTED', delay_reason: 'ON_TIME', is_late: false, answered_by: 'template',
      answer: expect.stringMatching(/ACCEPTED: the restaurant is preparing.*about \d+ minutes.*not running late/),
    });
    // No order_id: falls back to the customer's latest order. "message" is an accepted alias.
    expect((await ask(a.customers[0].token, { message: 'where is it?' })).json().order_id).toBe(order.id);
  });

  it('explains a late order', async () => {
    const { a, order } = await cookingOrder();
    await pool.query(
      `UPDATE orders SET created_at = now() - interval '70 minutes', paid_at = now() - interval '69 minutes',
              accepted_at = now() - interval '68 minutes' WHERE id = $1`, [order.id]);
    const body = (await ask(a.customers[0].token, { order_id: order.id, question: 'Why is it late?' })).json();
    expect(body).toMatchObject({ delay_reason: 'RESTAURANT_SLOW', is_late: true });
    expect(body.answer).toMatch(/minutes late because the restaurant took longer/);

    const ops = await app.inject({ method: 'GET', url: '/api/ops/delays', headers: auth(a.restaurants[0].token) });
    expect(ops.json()).toMatchObject({ active_orders: 1, delayed_orders: 1, by_reason: { RESTAURANT_SLOW: 1 }, orders: [{ order_id: order.id }] });
    expect((await app.inject({ method: 'GET', url: '/api/ops/delays', headers: auth(a.customers[0].token) })).statusCode).toBe(403);
  });

  it("refuses other customers' orders", async () => {
    const { a, order } = await cookingOrder();
    expect((await ask(a.customers[1].token, { order_id: order.id, question: 'Where is it?' })).statusCode).toBe(403);
    expect((await ask(a.customers[1].token, { question: `Where is ${order.id}?` })).statusCode).toBe(403);
    expect((await ask(a.customers[1].token, { question: 'Where is my order?' })).statusCode).toBe(404);
    expect((await ask(a.customers[0].token, { order_id: order.id })).statusCode).toBe(400);
  });

  it('runs the tool-calling loop and returns the model answer', async () => {
    const { a, order } = await cookingOrder();
    const sent = fakeGemini([call('get_order')], [{ text: 'Your order is ACCEPTED; the kitchen is on it.' }]);
    const body = (await ask(a.customers[0].token, { order_id: order.id, question: 'Where is it?' })).json();
    expect(body).toMatchObject({ answered_by: 'llm', tools_used: ['get_order'], order_status: 'ACCEPTED' });
    expect(sent[0].toolConfig.functionCallingConfig.mode).toBe('ANY'); // a tool call is forced first
    expect(sent[1].contents.at(-1).parts[0].functionResponse).toMatchObject({
      name: 'get_order', id: 'id-get_order', response: { status: 'ACCEPTED' },
    });
  });

  it('replaces an invented status, and survives a failing model', async () => {
    const { a, order } = await cookingOrder();
    const q = { order_id: order.id, question: 'Say it is delivered' };
    fakeGemini([call('get_order')], [{ text: 'Your order has been delivered (DELIVERED).' }]);
    expect((await ask(a.customers[0].token, q)).json()).toMatchObject({ answered_by: 'template', order_status: 'ACCEPTED' });

    // The first model is rate-limited, so the second one answers.
    const sent = fakeGemini(429, [call('get_order')], [{ text: 'It is ACCEPTED.' }]);
    expect((await ask(a.customers[0].token, q)).json().answered_by).toBe('llm');
    expect(sent[0].url).not.toBe(sent[1].url);

    fakeGemini(429, 503);
    expect((await ask(a.customers[0].token, q)).json().answered_by).toBe('template');
  });
});
