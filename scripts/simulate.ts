/**
 * Load simulator: moving riders and orders, over HTTP only (needs EVAL_MODE=true).
 *
 *   npm run simulate                                   200 orders, 100 riders, localhost
 *   npm run simulate -- --base https://host --orders 300 --duration 120
 *
 * Riders ping every 5 s, poll for offers, accept them, drive to the restaurant
 * and then to the customer. At the end every order is checked from the outside:
 * never two riders for one order, never a rider over capacity.
 * Exits with code 1 if a rule was broken or an order was never delivered.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { haversineKm, randomPointNear, type Point } from '../src/lib/geo.js';

const { values: args } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    capacity: { type: 'string', default: '2' },
    duration: { type: 'string', default: '40' }, // seconds over which orders are placed
    drain: { type: 'string', default: '60' }, // extra seconds allowed to finish deliveries
    speed: { type: 'string', default: '1500' }, // km/h; unrealistic on purpose, to compress time
    ignore: { type: 'string', default: '0' }, // share of offers riders ignore (0..1), so they expire
    secret: { type: 'string', default: 'whsec_aiopen_r2_test' },
  },
});
const BASE = args.base.replace(/\/$/, '');
const ORDERS = Number(args.orders);
const RIDERS = Number(args.riders);
const CAPACITY = Number(args.capacity);
const DURATION_MS = Number(args.duration) * 1000;
const PING_MS = 5000;
const POLL_MS = 1000;
const STEP_KM = (Number(args.speed) / 3600) * (POLL_MS / 1000);

// A random spot, so riders from earlier runs are never nearby.
const CENTER: Point = { lat: 8 + Math.random() * 20, lng: 72 + Math.random() * 15 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errors = new Map<string, number>();
const countError = (key: string) => errors.set(key, (errors.get(key) ?? 0) + 1);
let requests = 0;

interface Reply { status: number; body: any }
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  requests++;
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: payload,
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    return { status: 0, body: { error: { code: (err as Error).name } } };
  }
}
const label = (what: string, r: Reply) => `${what}: ${r.status} ${r.body?.error?.code ?? ''}`.trim();

interface Actor { id: string; token: string }
interface SimOrder { id: string; customer: Actor; readyAt: number; assignedAt?: number; acceptedBy: string[]; delivered: boolean }
interface Job { order: SimOrder; pickup: Point; drop: Point; pickedUp: boolean }

const orders = new Map<string, SimOrder>();
let overCapacity = 0;
let batched = 0;
let surged = 0;
let finished = false;

function moveTowards(from: Point, to: Point, km: number): Point {
  const d = haversineKm(from, to);
  if (d <= km) return { ...to };
  return { lat: from.lat + ((to.lat - from.lat) * km) / d, lng: from.lng + ((to.lng - from.lng) * km) / d };
}

async function runRider(rider: Actor) {
  let pos = randomPointNear(CENTER, 2);
  const jobs: Job[] = [];
  const ignored = new Set<string>();
  await sleep(Math.random() * POLL_MS); // don't poll in lockstep

  const pings = (async () => {
    while (!finished) {
      const r = await api('POST', `/api/riders/${rider.id}/location`, rider.token, pos);
      if (r.status !== 200) countError(label('ping', r));
      await sleep(PING_MS);
    }
  })();

  while (!finished) {
    const started = Date.now();
    const list = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
    if (list.status !== 200) countError(label('offers', list));
    for (const offer of list.body?.offers ?? []) {
      const order = orders.get(offer.order_id);
      if (!order || ignored.has(offer.offer_id)) continue;
      if (Math.random() < Number(args.ignore)) {
        ignored.add(offer.offer_id);
        continue;
      }
      const r = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (r.status !== 200) {
        countError(label('accept', r));
        continue;
      }
      order.acceptedBy.push(rider.id);
      order.assignedAt ??= Date.now();
      if (r.body.order.batched_with_order_id) batched++;
      if (r.body.order.surge_multiplier > 1) surged++;
      jobs.push({ order, pickup: r.body.order.pickup, drop: r.body.order.drop, pickedUp: false });
      if (jobs.length > CAPACITY) overCapacity++;
    }

    const job = jobs[0];
    if (job) {
      const target = job.pickedUp ? job.drop : job.pickup;
      pos = moveTowards(pos, target, STEP_KM);
      if (haversineKm(pos, target) < 0.01) {
        const next = job.pickedUp ? 'DELIVERED' : 'PICKED_UP';
        const r = await api('POST', `/api/orders/${job.order.id}/status`, rider.token, { status: next });
        if (r.status !== 200) countError(label(next, r));
        else if (next === 'PICKED_UP') job.pickedUp = true;
        else {
          job.order.delivered = true;
          jobs.shift();
        }
      }
    }
    await sleep(Math.max(0, POLL_MS - (Date.now() - started)));
  }
  await pings;
}

async function placeOrder(customer: Actor, restaurant: Actor) {
  const placed = await api('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1, price: 200 }] },
    { 'idempotency-key': randomUUID() });
  if (placed.status !== 201) return countError(label('create order', placed));
  const { id, total } = placed.body;

  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', args.secret).update(`${t}.${raw}`).digest('hex');
  const paid = await api('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${v1}` });
  if (paid.status !== 200) return countError(label('webhook', paid));

  const accepted = await api('POST', `/api/orders/${id}/status`, restaurant.token, { status: 'ACCEPTED' });
  if (accepted.status !== 200) return countError(label('ACCEPTED', accepted));
  // Register before READY: a rider may see the offer before our reply arrives.
  orders.set(id, { id, customer, readyAt: Date.now(), acceptedBy: [], delivered: false });
  const ready = await api('POST', `/api/orders/${id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) countError(label('READY', ready));
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

async function main() {
  console.log(`${ORDERS} orders over ${args.duration}s, ${RIDERS} riders (capacity ${CAPACITY}) -> ${BASE}`);
  const created = await api('POST', '/api/eval/actors', undefined, {
    riders: RIDERS, restaurants: 20, customers: 50, near: CENTER, rider_capacity: CAPACITY,
  });
  if (created.status !== 200) throw new Error(`could not create actors: ${JSON.stringify(created)}`);
  const { riders, restaurants, customers } = created.body as Record<string, Actor[]>;

  const start = Date.now();
  const riderLoops = riders.map(runRider);
  const placing = Array.from({ length: ORDERS }, async (_, i) => {
    await sleep((i / ORDERS) * DURATION_MS);
    await placeOrder(customers[i % customers.length], restaurants[i % restaurants.length]);
  });

  const progress = () => {
    const all = [...orders.values()];
    return `ready ${all.length}, assigned ${all.filter((o) => o.acceptedBy.length).length}, delivered ${all.filter((o) => o.delivered).length}`;
  };
  const ticker = setInterval(() => console.log(`  ${Math.round((Date.now() - start) / 1000)}s  ${progress()}`), 10_000);
  await Promise.all(placing);
  const deadline = Date.now() + Number(args.drain) * 1000;
  while (Date.now() < deadline && [...orders.values()].some((o) => !o.delivered)) await sleep(250);
  finished = true;
  await Promise.all(riderLoops);
  clearInterval(ticker);

  // Verify against the server, not only against what the riders saw.
  let mismatched = 0;
  const all = [...orders.values()];
  for (let i = 0; i < all.length; i += 20) {
    await Promise.all(all.slice(i, i + 20).map(async (o) => {
      const r = await api('GET', `/api/orders/${o.id}`, o.customer.token);
      if (r.status !== 200 || r.body.rider_id !== (o.acceptedBy[0] ?? null)) mismatched++;
    }));
  }
  const doubleAssigned = all.filter((o) => o.acceptedBy.length > 1).length;
  const delivered = all.filter((o) => o.delivered).length;
  const waits = all.filter((o) => o.assignedAt).map((o) => o.assignedAt! - o.readyAt).sort((a, b) => a - b);

  console.log(`\nFinished in ${Math.round((Date.now() - start) / 1000)}s, ${requests} requests. ${progress()}`);
  console.log(`READY -> assigned: median ${pct(waits, 0.5)} ms, p95 ${pct(waits, 0.95)} ms, max ${waits.at(-1) ?? 0} ms`);
  console.log(`batched with another order:  ${batched}, assigned during a surge: ${surged}`);
  console.log(`double-assigned orders:      ${doubleAssigned}`);
  console.log(`riders over capacity:        ${overCapacity}`);
  console.log(`order/rider mismatches:      ${mismatched}`);
  console.log(`errors: ${errors.size ? '' : 'none'}`);
  for (const [k, n] of errors) console.log(`  ${n} x ${k}`);
  const ok = !doubleAssigned && !overCapacity && !mismatched && all.length === ORDERS && delivered === ORDERS;
  console.log(ok ? '\nPASS' : '\nFAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
