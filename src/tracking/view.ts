import { pool } from '../db/pool.js';
import type { Point } from '../lib/geo.js';
import type { OrderRow } from '../orders/service.js';
import { getLastPing } from '../riders/location.js';
import { computeEta, type OtherOrder } from './eta.js';

export interface RiderLocation extends Point {
  at: string;
}

/** A rider's position is shown only while they are working on this order. */
export const isRiderOnOrder = (o: OrderRow) =>
  o.rider_id !== null && (o.status === 'READY' || o.status === 'PICKED_UP');

/** Last known position of the order's rider, or null. Tracking is best effort: a Redis error is not fatal. */
export async function riderLocation(o: OrderRow): Promise<RiderLocation | null> {
  if (!isRiderOnOrder(o)) return null;
  const ping = await getLastPing(o.rider_id!).catch(() => null);
  return ping && { lat: ping.lat, lng: ping.lng, at: ping.last_seen.toISOString() };
}

/** The rider's other active orders. Their stops can come before this order's customer. */
export async function otherOrders(o: OrderRow): Promise<OtherOrder[]> {
  if (!isRiderOnOrder(o)) return [];
  const { rows } = await pool.query<OtherOrder>(
    `SELECT id, status, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
     WHERE rider_id = $1 AND id <> $2 AND status IN ('READY', 'PICKED_UP')`,
    [o.rider_id, o.id],
  );
  return rows;
}

/** Everything about the order's rider that the ETA depends on. */
export interface RiderState {
  location: RiderLocation | null;
  others: OtherOrder[];
}

export async function riderState(o: OrderRow): Promise<RiderState> {
  const [location, others] = await Promise.all([riderLocation(o), otherOrders(o)]);
  return { location, others };
}

/** What a customer sees. Every tracking event carries this same full shape. */
export function trackingView(o: OrderRow, { location, others }: RiderState) {
  const eta = computeEta(o, location, others);
  return {
    order_id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    rider_id: o.rider_id,
    rider_location: location,
    eta_seconds: eta?.eta_seconds ?? null,
    eta_minutes: eta?.eta_minutes ?? null,
    eta_at: eta?.eta_at ?? null,
    distance_km: eta?.distance_km ?? null,
  };
}
