import { config } from '../config.js';
import { pool, withTx } from '../db/pool.js';
import { bus } from '../lib/events.js';
import { insertEvent, type OrderRow } from '../orders/service.js';
import { nearestRiders, onlineRiderCount } from '../riders/location.js';
import { expireDueOffers } from './offers.js';

/** Search radius grows while no rider is found: 5 km, then 8, then 12. */
const RADII_KM = [5, 8, 12];
const LANES = 4; // orders dispatched in parallel by one worker
const PING_WAKE_MS = 10_000;

type Result = 'empty' | 'offered' | 'no_rider' | 'dropped';

/**
 * Take ONE order off the queue and offer it to the nearest free rider, all in
 * one transaction. If the process dies midway everything rolls back and the
 * job is still queued.
 *
 * FOR UPDATE SKIP LOCKED: each job is claimed by one lane only; other lanes
 * and other processes skip it instead of waiting.
 */
async function dispatchOne(): Promise<Result> {
  return withTx(async (c) => {
    const { rows } = await c.query<OrderRow & { attempts: number; gave_up: boolean }>(
      `SELECT o.*, j.attempts, COALESCE(o.dispatch_deadline <= now(), false) AS gave_up
       FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
       WHERE j.run_at <= now()
       ORDER BY j.run_at
       LIMIT 1
       FOR UPDATE OF j, o SKIP LOCKED`,
    );
    const order = rows[0];
    if (!order) return 'empty';

    if (order.status !== 'READY' || order.rider_id || order.gave_up) {
      await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
      if (order.gave_up) await insertEvent(c, order.id, order.status, order.status, null, 'No rider found in time, needs ops');
      return 'dropped';
    }

    const radius = RADII_KM[Math.min(order.attempts, RADII_KM.length - 1)];
    const nearby = await nearestRiders({ lat: order.pickup_lat, lng: order.pickup_lng }, radius);

    if (nearby.length) {
      // Riders with a free slot who haven't declined. Riders this order was
      // never offered to come first, and within that the nearest first.
      const { rows: free } = await c.query<{ user_id: string }>(
        `SELECT r.user_id
         FROM unnest($1::uuid[]) WITH ORDINALITY AS n(id, rank)
         JOIN riders r ON r.user_id = n.id
         LEFT JOIN LATERAL (
           SELECT count(*) AS times, bool_or(status = 'DECLINED') AS declined
           FROM offers WHERE order_id = $2 AND rider_id = r.user_id
         ) past ON true
         WHERE r.active_load < r.capacity AND past.declined IS NOT TRUE
         ORDER BY past.times, n.rank
         LIMIT 20`,
        [nearby.map((r) => r.id), order.id],
      );

      for (const { user_id: riderId } of free) {
        // Reserve a slot. The list above may be stale by now, so this
        // conditional UPDATE decides: 0 rows means another lane took the last slot.
        const reserved = await c.query(
          'UPDATE riders SET active_load = active_load + 1 WHERE user_id = $1 AND active_load < capacity',
          [riderId],
        );
        if (reserved.rowCount === 0) continue;

        // The unique index offers_one_live_per_order rejects a second live offer.
        await c.query(
          `INSERT INTO offers (order_id, rider_id, distance_km, expires_at)
           VALUES ($1, $2, $3, clock_timestamp() + make_interval(secs => $4))`,
          [order.id, riderId, nearby.find((r) => r.id === riderId)?.distanceKm, config.OFFER_TTL_SEC],
        );
        await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
        return 'offered';
      }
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
  });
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
        while ((await dispatchOne()) !== 'empty');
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
