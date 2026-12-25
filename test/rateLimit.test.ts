import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { auth, createActors, makeApp, paymentEvent, sendWebhook, somewhere } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  config.RATE_LIMIT_PER_MIN = 30;
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
  config.RATE_LIMIT_PER_MIN = 6000;
});

const times = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const count = (res: { statusCode: number }[], code: number) => res.filter((r) => r.statusCode === code).length;
const list = (headers: Record<string, string>, ip = '10.0.0.1') =>
  app.inject({ method: 'GET', url: '/api/orders', headers, remoteAddress: ip });

it('limits each user separately, even on one IP', async () => {
  const a = await createActors(app, { customers: 2 }, somewhere());
  const res = await times(40, () => list(auth(a.customers[0].token)));
  expect([count(res, 200), count(res, 429)]).toEqual([30, 10]);
  const blocked = res.find((r) => r.statusCode === 429)!;
  expect(blocked.json().error).toMatchObject({ code: 'RATE_LIMITED', details: { limit: 30, retry_after_seconds: expect.any(Number) } });
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  // Same IP, another user: not affected.
  expect((await list(auth(a.customers[1].token))).statusCode).toBe(200);
  // Changing IP doesn't help the blocked user.
  expect((await list(auth(a.customers[0].token), '10.0.0.2')).statusCode).toBe(429);
});

it('counts forged tokens and faked proxy headers against the real IP', async () => {
  const forge = (i: number) =>
    `x.${Buffer.from(JSON.stringify({ sub: `fake-${i}`, role: 'customer' })).toString('base64url')}.x`;
  const res = await times(40, (i) =>
    list({ ...auth(forge(i)), 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': `198.51.100.${i}` }));
  expect([count(res, 401), count(res, 429)]).toEqual([30, 10]);
});

it('slows down password guessing', async () => {
  const res = await times(25, () =>
    app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '10.0.0.5', payload: { email: 'nobody@test.dev', password: 'guess-guess' } }));
  expect([count(res, 401), count(res, 429)]).toEqual([20, 5]);
});

it('never limits health checks or signed payment webhooks', async () => {
  const health = await times(60, () => app.inject({ method: 'GET', url: '/health' }));
  expect(count(health, 200)).toBe(60);
  const hooks = await times(60, () => sendWebhook(app, paymentEvent('3f0c1f5e-6c55-4b8e-9a53-0d6f2b8f7a11', 1)));
  expect(count(hooks, 404)).toBe(60); // unknown order, but not 429
});
