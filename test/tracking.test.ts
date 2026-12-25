import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDispatcher } from '../src/dispatch/worker.js';
import { computeEta } from '../src/tracking/eta.js';
import {
  act, auth, createActors, firstOffer, makeApp, paymentEvent, ping, placeOrder, sendWebhook, setStatus, somewhere, until,
} from './helpers.js';

let app: FastifyInstance;
let base: string;
const dispatcher = createDispatcher();

beforeAll(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  dispatcher.start();
});
afterAll(async () => {
  await dispatcher.stop();
  await app.close();
});

interface TrackEvent {
  type: string;
  status: string;
  payment_status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number; at: string } | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
}

/** Minimal SSE client: collects events until the server ends the stream. */
async function track(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(base + url, { headers, signal: abort.signal });
  const events: TrackEvent[] = [];
  const state = { ended: false };
  if (res.status === 200) {
    void (async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      try {
        for await (const chunk of res.body!) {
          buffer += decoder.decode(chunk, { stream: true });
          for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const data = block.split('\n').find((l) => l.startsWith('data: '));
            if (!data) continue;
            const event = JSON.parse(data.slice(6)) as TrackEvent;
            expect(block).toContain(`event: ${event.type}\n`);
            events.push(event);
          }
        }
        state.ended = true;
      } catch {
        // aborted by the test
      }
    })();
  }
  const waitFor = (match: (e: TrackEvent) => boolean) => until(async () => events.find(match));
  return { res, events, state, waitFor, stop: () => abort.abort() };
}

describe('ETA', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const base = {
    status: 'PLACED' as const, rider_id: null, accepted_at: null,
    pickup_lat: 19, pickup_lng: 72.8, drop_lat: 19.03, drop_lng: 72.8, // 3.3 km apart
  };
  const minutes = (o: object, rider: { lat: number; lng: number } | null = null) =>
    computeEta({ ...base, ...o }, rider, now)!.eta_minutes;

  it('is sensible at each stage and shrinks as the order progresses', () => {
    const placed = minutes({});
    const cooking = minutes({ status: 'ACCEPTED', accepted_at: new Date(now - 10 * 60_000) });
    const waiting = minutes({ status: 'READY' });
    const riderFar = minutes({ status: 'READY', rider_id: 'r' }, { lat: 18.98, lng: 72.8 });
    const riderNear = minutes({ status: 'READY', rider_id: 'r' }, { lat: 18.999, lng: 72.8 });
    const halfway = minutes({ status: 'PICKED_UP', rider_id: 'r' }, { lat: 19.015, lng: 72.8 });
    const arriving = minutes({ status: 'PICKED_UP', rider_id: 'r' }, { lat: 19.0299, lng: 72.8 });
    expect([placed, cooking, waiting]).toEqual([36, 26, 21]);
    expect(riderFar).toBeGreaterThan(riderNear);
    expect(riderNear).toBeGreaterThan(halfway);
    expect(halfway).toBe(8);
    expect(arriving).toBe(1);
    expect(computeEta({ ...base, status: 'DELIVERED' }, null, now)).toBeNull();
  });
});

describe('live tracking stream', () => {
  it('follows an order from placement to delivery', async () => {
    const a = await createActors(app, { riders: 1 }, somewhere());
    const [rider] = a.riders;
    const [customer] = a.customers;
    const [restaurant] = a.restaurants;
    const order = (await placeOrder(app, a)).json();
    const url = `/api/orders/${order.id}/track`;

    const t = await track(`${url}?token=${customer.token}`); // as a browser would
    const viaHeader = await track(url, auth(customer.token));
    expect(t.res.headers.get('content-type')).toContain('text/event-stream');
    const first = await t.waitFor(() => true);
    expect(first).toMatchObject({ type: 'snapshot', status: 'PLACED', rider_id: null, rider_location: null });
    expect(first.eta_minutes).toBeGreaterThan(15);

    await sendWebhook(app, paymentEvent(order.id, order.total));
    await t.waitFor((e) => e.type === 'payment' && e.payment_status === 'PAID');
    await setStatus(app, restaurant.token, order.id, 'ACCEPTED');
    await setStatus(app, restaurant.token, order.id, 'READY');
    await t.waitFor((e) => e.type === 'status' && e.status === 'READY');

    // Pings of a rider who isn't assigned yet must not reach the customer.
    await ping(app, rider, order.pickup);
    const offer = await firstOffer(app, rider);
    expect(t.events.some((e) => e.rider_location)).toBe(false);

    await act(app, rider, offer.offer_id, 'accept');
    const assigned = await t.waitFor((e) => e.type === 'assigned');
    expect(assigned.rider_id).toBe(rider.id);
    expect(assigned.rider_location).toMatchObject(order.pickup);

    await setStatus(app, rider.token, order.id, 'PICKED_UP');
    await t.waitFor((e) => e.status === 'PICKED_UP');
    const etas: number[] = [];
    for (const part of [0.25, 0.5, 0.75, 1]) {
      const pos = {
        lat: order.pickup.lat + (order.drop.lat - order.pickup.lat) * part,
        lng: order.pickup.lng + (order.drop.lng - order.pickup.lng) * part,
      };
      await ping(app, rider, pos);
      const e = await t.waitFor((x) => x.type === 'location' && x.rider_location!.lat === pos.lat);
      etas.push(e.eta_seconds!);
    }
    expect([...etas].sort((x, y) => y - x)).toEqual(etas);
    expect(etas[3]).toBe(30); // at the door

    const got = (await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(customer.token) })).json();
    expect(got).toMatchObject({ status: 'PICKED_UP', rider_location: order.drop });

    await setStatus(app, rider.token, order.id, 'DELIVERED');
    const last = await t.waitFor((e) => e.status === 'DELIVERED');
    expect(last).toMatchObject({ eta_seconds: null, rider_location: null });
    await until(async () => t.state.ended && viaHeader.state.ended);
    expect(viaHeader.events.map((e) => e.type)).toEqual(t.events.map((e) => e.type));

    // A finished order: one snapshot, then the end. A reconnecting browser is told to stop.
    const again = await track(url, auth(customer.token));
    await until(async () => again.state.ended);
    expect(again.events.map((e) => [e.type, e.status])).toEqual([['snapshot', 'DELIVERED']]);
    expect((await track(url, { ...auth(customer.token), 'last-event-id': '1' })).res.status).toBe(204);
  });

  it('joins midway with the rider position already in the snapshot', async () => {
    const a = await createActors(app, { riders: 1 }, somewhere());
    const order = (await placeOrder(app, a)).json();
    await sendWebhook(app, paymentEvent(order.id, order.total));
    await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
    await setStatus(app, a.restaurants[0].token, order.id, 'READY');
    const offer = await firstOffer(app, a.riders[0]);
    await act(app, a.riders[0], offer.offer_id, 'accept');
    const t = await track(`/api/orders/${order.id}/track`, auth(a.customers[0].token));
    const snap = await t.waitFor(() => true);
    expect(snap.rider_id).toBe(a.riders[0].id);
    expect(snap.rider_location).not.toBeNull();
    t.stop();
  });

  it('rejects strangers and missing tokens with a normal JSON error', async () => {
    const a = await createActors(app, { customers: 2 }, somewhere());
    const order = (await placeOrder(app, a)).json();
    const url = `/api/orders/${order.id}/track`;
    expect((await track(url)).res.status).toBe(401);
    const stranger = await track(url, auth(a.customers[1].token));
    expect(stranger.res.status).toBe(403);
    expect((await stranger.res.json()).error.code).toBe('FORBIDDEN');
  });

  it('serves many streams at once', async () => {
    const a = await createActors(app, {}, somewhere());
    const order = (await placeOrder(app, a)).json();
    const streams = await Promise.all(
      Array.from({ length: 50 }, () => track(`/api/orders/${order.id}/track`, auth(a.customers[0].token))),
    );
    await setStatus(app, a.customers[0].token, order.id, 'CANCELLED');
    await until(async () => streams.every((s) => s.state.ended));
    for (const s of streams) expect(s.events.at(-1)!.status).toBe('CANCELLED');
  });
});
