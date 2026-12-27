import type pg from 'pg';
import { config } from '../config.js';
import { pool, withTx } from '../db/pool.js';
import { bus } from '../lib/events.js';
import { insertEvent, type OrderRow } from '../orders/service.js';
import { nearestRiders, onlineRiderCount, type NearbyRider } from '../riders/location.js';
import { expireDueOffers } from './offers.js';
import { preferBatching, type Candidate } from './strategy.js';
import { ZONE_KM, zoneSurge } from './surge.js';

/** Search radius grows while no rider is found: 5 km, then 8, then 12. */
const RADII_KM = [ZONE_KM, 8, 12];
const LANES = 4; // orders dispatched in parallel by one worker
const PING_WAKE_MS = 10_000;

const FAILED_RETRY_SEC = 5;

type Result = 'empty' | 'offered' | 'no_rider' | 'dropped' | 'failed';

/**
 * Of the riders nearby, those with a free slot who haven't declined this order.
 * Riders it was never offered to come first, and within that the nearest first.
 */
async function freeRiders(c: pg.PoolClient, orderId: string, nearby: NearbyRider[]): Promise<Candidate[]> {
  if (!nearby.length) return [];
  const { rows } = await c.query<{ user_id: string; held_id: string | null } & Record<'plat' | 'plng' | 'dlat' | 'dlng', number>>(
    `SELECT r.user_id, held.id AS held_id, held.pickup_lat AS plat, held.pickup_lng AS plng,
            held.drop_lat AS dlat, held.drop_lng AS dlng
     FROM unnest($1::uuid[]) WITH ORDINALITY AS n(id, rank)
     JOIN riders r ON r.user_id = n.id
     LEFT JOIN LATERAL (
       SELECT count(*) AS times, bool_or(status = 'DECLINED') AS declined
       FROM offers WHERE order_id = $2 AND rider_id = r.user_id
     ) past ON true
     LEFT JOIN LATERAL (  -- the rider's only order, offered or accepted, if not collected yet.
                          -- Skipped if they already had their chance at this order.
       SELECT o.id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
       FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE r.active_load = 1 AND past.times = 0 AND f.rider_id = r.user_id
         AND f.status IN ('PENDING', 'ACCEPTED') AND o.status = 'READY'
       LIMIT 1
     ) held ON true
     WHERE r.active_load < r.capacity AND past.declined IS NOT TRUE
     ORDER BY past.times, n.rank
     LIMIT 20`,
    [nearby.map((r) => r.id), orderId],
  );
  const distance = new Map(nearby.map((r) => [r.id, r.distanceKm]));
  return rows.map((r) => ({
    riderId: r.user_id,
    distanceKm: distance.get(r.user_id)!,
    holding: r.held_id
      ? { orderId: r.held_id, pickup: { lat: r.plat, lng: r.plng }, drop: { lat: r.dlat, lng: r.dlng } }
      : undefined,
  }));
}

/**
 * Take ONE order off the queue and offer it to the nearest free rider, all in
 * one transaction. If the process dies midway everything rolls back and the
 * job is still queued.
 *
 * FOR NO KEY UPDATE ... SKIP LOCKED: each job is claimed by one lane only; other lanes
 * and other processes skip it instead of waiting.
 */
async function dispatchOne(log: (err: unknown) => void): Promise<Result> {
  let claimed: string | undefined;
  try {
    return await withTx((c) => dispatchNext(c, (orderId) => (claimed = orderId)));
  } catch (err) {
    if (!claimed) throw err;
    // Move this job back, so one order that always fails can't block the others.
    log(err);
    await pool.query(
      `UPDATE dispatch_jobs SET attempts = attempts + 1, last_error = $2, run_at = now() + make_interval(secs => $3)
       WHERE order_id = $1`,
      [claimed, String((err as Error).message).slice(0, 300), FAILED_RETRY_SEC],
    );
    return 'failed';
  }
}

async function dispatchNext(c: pg.PoolClient, onClaim: (orderId: string) => void): Promise<Result> {
  const { rows } = await c.query<OrderRow & { attempts: number; gave_up: boolean }>(
    `SELECT o.*, j.attempts, COALESCE(o.dispatch_deadline <= now(), false) AS gave_up
     FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
     WHERE j.run_at <= now()
     ORDER BY j.run_at
     LIMIT 1
     FOR NO KEY UPDATE OF j, o SKIP LOCKED`,
  );
  const order = rows[0];
  if (!order) return 'empty';
  onClaim(order.id);

  if (order.status !== 'READY' || order.rider_id || order.gave_up) {
    await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
    if (order.gave_up) await insertEvent(c, order.id, order.status, order.status, null, 'No rider found in time, needs ops');
    return 'dropped';
  }

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const inZone = await nearestRiders(pickup, ZONE_KM);
  const { surge, multiplier } = await zoneSurge(c, pickup, inZone);

  // Normally the radius grows with each failed attempt. In a surge, search the widest one at once.
  const radius = surge ? RADII_KM.at(-1)! : RADII_KM[Math.min(order.attempts, RADII_KM.length - 1)];
  const nearby = radius === ZONE_KM ? inZone : await nearestRiders(pickup, radius);

  for (const rider of preferBatching(await freeRiders(c, order.id, nearby), { pickup, drop }, surge)) {
    // Reserve a slot. The list may be stale by now, so this conditional
    // UPDATE decides: 0 rows means another lane took the last slot.
    const reserved = await c.query(
      'UPDATE riders SET active_load = active_load + 1 WHERE user_id = $1 AND active_load < capacity',
      [rider.riderId],
    );
    if (reserved.rowCount === 0) continue;

    // The unique index offers_one_live_per_order rejects a second live offer.
    await c.query(
      `INSERT INTO offers (order_id, rider_id, distance_km, batched_with, surge_multiplier, expires_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6))`,
      [order.id, rider.riderId, rider.distanceKm, rider.batchedWith ?? null, multiplier, config.OFFER_TTL_SEC],
    );
    await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
    return 'offered';
  }

  // Nobody free: try again shortly, less often as time goes on.
  await c.query(
    `UPDATE dispatch_jobs
     SET attempts = attempts + 1, last_error = 'NO_RIDER_AVAILABLE',
         run_at = now() + make_interval(secs => CASE WHEN attempts < 30 THEN 2 ELSE 10 END)
     WHERE order_id = $1`,
    [order.id],
  );
  return 'no_rider';
}

/**
 * The async dispatch worker. It runs in the same process as the API but never
 * inside an HTTP request: handlers only write a queue row and emit a wake-up.
 *
 * It sleeps until the next known event (an offer expiring or a retry falling
 * due) instead of polling, so an idle deployment doesn't keep the database
 * awake. While no rider is online, retries are parked until the next ping.
 * All state is in Postgres: a restart simply runs a cycle and carries on.
 */
export function createDispatcher(log: (err: unknown) => void = console.error) {
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> | undefined;
  let again = false;
  let stopped = true;
  let parked = false;
  let lastCycle = 0;

  /** Expire old offers, then drain the queue. */
  async function cycle() {
    lastCycle = Date.now();
    await expireDueOffers();
    await Promise.all(
      Array.from({ length: LANES }, async () => {
        while ((await dispatchOne(log)) !== 'empty');
      }),
    );
  }

  /** Milliseconds until something is due, or null if there's nothing to wait for. */
  async function nextDelay(): Promise<number | null> {
    const { rows } = await pool.query<{ offer_ms: number | null; job_ms: number | null }>(
      `SELECT (extract(epoch FROM (SELECT min(expires_at) FROM offers WHERE status = 'PENDING') - clock_timestamp()) * 1000)::float8 AS offer_ms,
              (extract(epoch FROM (SELECT min(run_at) FROM dispatch_jobs) - clock_timestamp()) * 1000)::float8 AS job_ms`,
    );
    const { offer_ms, job_ms } = rows[0];
    parked = job_ms !== null && (await onlineRiderCount()) === 0;
    const due = [offer_ms, parked ? null : job_ms].filter((ms): ms is number => ms !== null);
    return due.length ? Math.max(50, Math.min(...due) + 5) : null;
  }

  async function run() {
    let delay: number | null = 2000; // after an error, retry in 2 s
    try {
      do {
        again = false;
        await cycle();
      } while (again && !stopped);
      delay = await nextDelay();
    } catch (err) {
      log(err);
    }
    if (!stopped && delay !== null) timer = setTimeout(wake, delay);
  }

  /** Run a cycle now. If one is already running, run another right after it. */
  function wake() {
    if (stopped) return;
    if (current) {
      again = true;
      return;
    }
    clearTimeout(timer);
    current = run().finally(() => {
      current = undefined;
      if (again) wake(); // woken while calculating the next delay
    });
  }

  function onPing() {
    if (parked || Date.now() - lastCycle > PING_WAKE_MS) {
      parked = false;
      wake();
    }
  }

  return {
    start() {
      stopped = false;
      bus.on('dispatch:wake', wake);
      bus.on('rider:ping', onPing);
      wake(); // recover anything left from before a restart
    },
    async stop() {
      stopped = true;
      again = false;
      bus.off('dispatch:wake', wake);
      bus.off('rider:ping', onPing);
      clearTimeout(timer);
      await current;
      clearTimeout(timer);
    },
  };
}
