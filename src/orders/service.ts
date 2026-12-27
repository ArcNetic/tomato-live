import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { AuthUser } from '../auth/auth.js';
import { pool, withTx, type Db } from '../db/pool.js';
import { AppError, badRequest, forbidden, notFound } from '../errors.js';
import { publishOrderEvent, wakeDispatcher } from '../lib/events.js';
import type { Point } from '../lib/geo.js';
import { assertTransition, STATUS_TIMESTAMP, type OrderStatus } from './stateMachine.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: string;
  items: unknown;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  cancel_reason: string | null;
  batched_with: string | null;
  surge_multiplier: number;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

/** The public JSON shape of an order. Always includes id, status, total. */
export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    cancel_reason: o.cancel_reason,
    batched_with_order_id: o.batched_with,
    surge_multiplier: o.surge_multiplier,
    timestamps: {
      created_at: o.created_at,
      paid_at: o.paid_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    },
  };
}

// ---------------------------------------------------------------- create

export interface CreateOrderInput {
  restaurant_id: string;
  items?: { name: string; qty: number; price: number }[];
  total?: number;
  drop?: Point;
}

/** Key-order-independent JSON, so {a,b} and {b,a} hash the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}
const hashRequest = (body: unknown) => createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Idempotent order creation.
 * - New key: insert and return { order, created: true }.
 * - Same key, same body: return the ORIGINAL order, { created: false }.
 * - Same key, different body: 422 IDEMPOTENCY_MISMATCH.
 * Race-safe: the UNIQUE (customer_id, idempotency_key) constraint decides.
 * Two parallel requests with the same key: one inserts, the other's
 * ON CONFLICT DO NOTHING returns no row, and it reads the winner's order.
 */
export async function createOrder(customerId: string, idempotencyKey: string, input: CreateOrderInput) {
  const requestHash = hashRequest(input);

  // Fast path for retries: the key was already used.
  const existing = await findByIdempotencyKey(pool, customerId, idempotencyKey);
  if (existing) return replayResult(existing, requestHash);

  const { rows: restaurants } = await pool.query(
    `SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`,
    [input.restaurant_id],
  );
  const restaurant = restaurants[0];
  if (!restaurant) throw notFound('Restaurant');
  if (restaurant.lat == null) throw badRequest('Restaurant has no location');

  let drop = input.drop;
  if (!drop) {
    const { rows } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [customerId]);
    if (rows[0]?.lat == null) throw badRequest('drop location is required (customer has no default location)');
    drop = { lat: rows[0].lat, lng: rows[0].lng };
  }

  // An explicit total wins; otherwise sum the items. With neither, total is 0
  // and is taken from the first successful payment (see payments/routes.ts).
  const items = input.items ?? [];
  const total = round2(input.total ?? items.reduce((sum, i) => sum + i.qty * i.price, 0));

  const inserted = await withTx(async (c) => {
    const { rows } = await c.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng,
                           drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, restaurant.id, JSON.stringify(items), total, restaurant.lat, restaurant.lng,
        drop.lat, drop.lng, idempotencyKey, requestHash],
    );
    if (rows[0]) {
      await insertEvent(c, rows[0].id, null, 'PLACED', { sub: customerId, role: 'customer' }, 'Order placed');
    }
    return rows[0];
  });
  if (inserted) return { order: inserted, created: true };

  // Lost the race to a parallel request with the same key.
  const winner = await findByIdempotencyKey(pool, customerId, idempotencyKey);
  if (!winner) throw new AppError(500, 'INTERNAL', 'Idempotent insert conflict but no order found');
  return replayResult(winner, requestHash);
}

async function findByIdempotencyKey(db: Db, customerId: string, key: string) {
  const { rows } = await db.query<OrderRow & { request_hash: string }>(
    'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, key],
  );
  return rows[0];
}

function replayResult(order: OrderRow & { request_hash: string }, requestHash: string) {
  if (order.request_hash !== requestHash) {
    throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'This Idempotency-Key was already used with a different request body');
  }
  return { order, created: false };
}

// ---------------------------------------------------------------- read

export async function getOrder(db: Db, id: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  return rows[0];
}

/** Customer: own orders. Restaurant: its orders. Rider: assigned or offered to them. Admin: all. */
export async function assertCanView(order: OrderRow, user: AuthUser) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.sub) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.sub) return;
  if (user.role === 'rider') {
    if (order.rider_id === user.sub) return;
    const { rowCount } = await pool.query('SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 LIMIT 1', [order.id, user.sub]);
    if (rowCount) return;
  }
  throw forbidden('You cannot view this order');
}

export async function listOrders(user: AuthUser, status?: OrderStatus, limit = 50) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (user.role === 'customer') where.push(`customer_id = $${params.push(user.sub)}`);
  if (user.role === 'restaurant') where.push(`restaurant_id = $${params.push(user.sub)}`);
  if (user.role === 'rider') where.push(`rider_id = $${params.push(user.sub)}`);
  if (status) where.push(`status = $${params.push(status)}`);
  const sql = `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY created_at DESC LIMIT $${params.push(limit)}`;
  return (await pool.query<OrderRow>(sql, params)).rows;
}

// ---------------------------------------------------------------- transitions

export async function insertEvent(
  db: Db, orderId: string, from: string | null, to: string, actor: AuthUser | null, note?: string,
) {
  await db.query(
    `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, note)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orderId, from, to, actor?.sub ?? null, actor?.role ?? null, note ?? null],
  );
}

/** Give back one capacity slot to a rider. Never goes below zero. */
export async function releaseRiderSlot(db: Db, riderId: string) {
  await db.query('UPDATE riders SET active_load = active_load - 1 WHERE user_id = $1 AND active_load > 0', [riderId]);
}

const DISPATCH_WINDOW = '10 minutes';

/**
 * Put an order on the dispatch queue, inside the caller's transaction.
 * newWindow restarts the time the dispatcher may spend looking for a rider.
 */
export async function enqueueDispatch(db: Db, orderId: string, newWindow = false) {
  if (newWindow) {
    await db.query(`UPDATE orders SET dispatch_deadline = now() + $2::interval WHERE id = $1`, [orderId, DISPATCH_WINDOW]);
  }
  await db.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [orderId]);
}

/**
 * Move an order to a new status.
 * SELECT ... FOR NO KEY UPDATE locks the order row, so two concurrent transitions on
 * the same order run one after the other: the second sees the new status and
 * is rejected if it is no longer legal.
 */
export async function transitionOrder(orderId: string, to: OrderStatus, actor: AuthUser, reason?: string) {
  const updated = await withTx(async (c) => {
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
    const order = rows[0];
    if (!order) throw notFound('Order');
    assertTransition(order, to, actor);
    return applyTransition(c, order, to, actor, reason);
  });
  afterTransition(updated);
  return updated;
}

/**
 * Apply a transition already checked by assertTransition, inside the caller's
 * transaction (the order row must be locked). Also used by the payment webhook
 * for auto-accept.
 */
export async function applyTransition(
  c: pg.PoolClient, order: OrderRow, to: OrderStatus, actor: AuthUser | null, reason?: string,
) {
  const col = STATUS_TIMESTAMP[to];
  const { rows } = await c.query<OrderRow>(
    `UPDATE orders SET status = $2, ${col} = now(), cancel_reason = COALESCE($3, cancel_reason)
     WHERE id = $1 RETURNING *`,
    [order.id, to, to === 'CANCELLED' ? (reason ?? 'cancelled') : null],
  );
  await insertEvent(c, order.id, order.status, to, actor, reason);

  if (to === 'READY') {
    // Hand the order to the dispatcher through the queue (never dispatch inside this request).
    await enqueueDispatch(c, order.id, true);
  }
  if (to === 'CANCELLED') {
    await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
    // Withdraw pending offers and give their reserved slots back.
    const { rows: withdrawn } = await c.query<{ rider_id: string }>(
      `UPDATE offers SET status = 'CANCELLED', resolved_at = now()
       WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
      [order.id],
    );
    for (const o of withdrawn) await releaseRiderSlot(c, o.rider_id);
    if (order.rider_id) await releaseRiderSlot(c, order.rider_id);
  }
  if (to === 'DELIVERED' && order.rider_id) {
    await releaseRiderSlot(c, order.rider_id);
  }
  return rows[0];
}

/** Side effects after COMMIT: notify trackers and wake the dispatcher. */
export function afterTransition(order: OrderRow) {
  publishOrderEvent(order.id, 'status', { status: order.status, rider_id: order.rider_id });
  // READY adds work; DELIVERED and CANCELLED free a rider slot that waiting orders can use.
  if (order.status === 'READY' || order.status === 'DELIVERED' || order.status === 'CANCELLED') wakeDispatcher();
}
