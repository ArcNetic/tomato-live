import type pg from 'pg';
import type { AuthUser } from '../auth/auth.js';
import { pool, withTx } from '../db/pool.js';
import { conflict, notFound } from '../errors.js';
import { publishOrderEvent, wakeDispatcher } from '../lib/events.js';
import { enqueueDispatch, insertEvent, releaseRiderSlot, type OrderRow } from '../orders/service.js';

/**
 * Lock order: every transaction here locks the ORDER row first, then touches
 * its offer and rider. Order transitions do the same, so they can't deadlock,
 * and accept / expire / cancel on one order run strictly one after another.
 * NO KEY: a new offer that refers to this order through batched_with doesn't
 * have to wait for this lock. With plain FOR UPDATE it would, while holding the
 * rider's row, and that can deadlock.
 */
async function lockOrderOfOffer(c: pg.PoolClient, offerId: string): Promise<OrderRow | undefined> {
  const { rows } = await c.query<OrderRow>(
    'SELECT * FROM orders WHERE id = (SELECT order_id FROM offers WHERE id = $1) FOR NO KEY UPDATE',
    [offerId],
  );
  return rows[0];
}

/** Offers the rider can still accept. */
export async function pendingOffers(riderId: string) {
  const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
     ORDER BY created_at`,
    [riderId],
  );
  return rows;
}

async function assertOwnOffer(offerId: string, riderId: string) {
  const { rowCount } = await pool.query('SELECT 1 FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  if (!rowCount) throw notFound('Offer');
}

const OFFER_CLOSED: Record<string, [string, string]> = {
  PENDING: ['OFFER_EXPIRED', 'This offer has expired'], // past expires_at, not swept yet
  EXPIRED: ['OFFER_EXPIRED', 'This offer has expired and moved on to another rider'],
  ACCEPTED: ['OFFER_ALREADY_ACCEPTED', 'You already accepted this offer'],
  DECLINED: ['OFFER_DECLINED', 'You declined this offer'],
  CANCELLED: ['OFFER_CANCELLED', 'The order was cancelled'],
};

/**
 * Accept an offer. The rider's capacity slot was reserved when the offer was
 * made, so accepting only has to win the offer itself.
 * The UPDATE needs status = PENDING and an unexpired expires_at. Expiry needs
 * PENDING too, so exactly one of the two can ever succeed: a late accept
 * changes 0 rows and gets 409.
 * clock_timestamp() is the real current time; now() would be the start of this
 * transaction, which may have waited for the order lock.
 */
export async function acceptOffer(offerId: string, rider: AuthUser): Promise<OrderRow> {
  await assertOwnOffer(offerId, rider.sub);
  const order = await withTx(async (c) => {
    const locked = await lockOrderOfOffer(c, offerId);
    if (!locked) throw notFound('Offer');

    const won = await c.query(
      `UPDATE offers SET status = 'ACCEPTED', resolved_at = now()
       WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [offerId, rider.sub],
    );
    if (won.rowCount === 0) {
      const { rows } = await c.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [offerId]);
      const [code, message] = OFFER_CLOSED[rows[0].status];
      throw conflict(code, message);
    }

    const { rows } = await c.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = now(),
              batched_with = f.batched_with, surge_multiplier = f.surge_multiplier
       FROM offers f
       WHERE orders.id = $1 AND f.id = $3 AND orders.rider_id IS NULL AND orders.status = 'READY' RETURNING orders.*`,
      [locked.id, rider.sub, offerId],
    );
    // Can't happen while the invariants hold. If it does, roll everything back.
    if (!rows[0]) throw conflict('ORDER_NOT_AVAILABLE', 'This order can no longer be assigned');
    await insertEvent(c, locked.id, 'READY', 'READY', rider, 'Rider assigned');
    return rows[0];
  });
  publishOrderEvent(order.id, 'assigned', { status: order.status, rider_id: order.rider_id });
  return order;
}

/** Close a pending offer without a winner, free the rider's slot, and queue the order again. */
async function closeOffer(offerId: string, to: 'EXPIRED' | 'DECLINED'): Promise<boolean> {
  return withTx(async (c) => {
    const order = await lockOrderOfOffer(c, offerId);
    if (!order) return false;
    const { rows } = await c.query<{ rider_id: string }>(
      `UPDATE offers SET status = $2, resolved_at = now()
       WHERE id = $1 AND status = 'PENDING' AND ($2 = 'DECLINED' OR expires_at <= clock_timestamp())
       RETURNING rider_id`,
      [offerId, to],
    );
    if (!rows[0]) return false; // accepted, cancelled or already expired
    await releaseRiderSlot(c, rows[0].rider_id);
    if (order.status === 'READY') await enqueueDispatch(c, order.id);
    return true;
  });
}

export async function declineOffer(offerId: string, riderId: string) {
  await assertOwnOffer(offerId, riderId);
  if (!(await closeOffer(offerId, 'DECLINED'))) throw conflict('OFFER_CLOSED', 'This offer is no longer open');
  wakeDispatcher();
}

/** Expire every offer past its deadline. Returns how many were expired. */
export async function expireDueOffers(): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= now() ORDER BY expires_at LIMIT 500`,
  );
  let expired = 0;
  const queue = rows.map((r) => r.id);
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        if (await closeOffer(id, 'EXPIRED')) expired++;
      }
    }),
  );
  return expired;
}
