import type { Point } from '../lib/geo.js';
import type { OrderRow } from '../orders/service.js';
import { getLastPing } from '../riders/location.js';
import { computeEta } from './eta.js';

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

/** What a customer sees. Every tracking event carries this same full shape. */
export function trackingView(o: OrderRow, location: RiderLocation | null) {
  const eta = computeEta(o, location);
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
