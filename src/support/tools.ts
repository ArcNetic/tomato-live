import { pool } from '../db/pool.js';
import { haversineKm, type Point } from '../lib/geo.js';
import type { OrderRow } from '../orders/service.js';
import { getLastPing } from '../riders/location.js';
import { riderState, trackingView } from '../tracking/view.js';
import { analyzeDelay } from './delay.js';

const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
const km = (a: Point, b: Point) => Math.round(haversineKm(a, b) * 10) / 10; // straight line
const time = (d: Date | string | null) => (d ? `${clock.format(new Date(d))} IST` : null);

/** What the status means in plain words, so nobody has to guess it. */
export function statusMeaning(o: Pick<OrderRow, 'status' | 'payment_status' | 'rider_id'>): string {
  switch (o.status) {
    case 'PLACED':
      if (o.payment_status === 'FAILED') return 'the payment failed, so the restaurant cannot start';
      if (o.payment_status === 'PENDING') return 'we are waiting for the payment, and the restaurant starts after that';
      return 'it is paid, and we are waiting for the restaurant to accept it';
    case 'ACCEPTED':
      return 'the restaurant is preparing your food';
    case 'READY':
      return o.rider_id
        ? 'your food is ready and a rider is on the way to the restaurant to collect it'
        : 'your food is ready and we are finding a rider for it';
    case 'PICKED_UP':
      return 'the rider has your food and is on the way to you';
    case 'DELIVERED':
      return 'it has been delivered';
    case 'CANCELLED':
      return 'it was cancelled';
  }
}

/**
 * The tools the model may call. They take no arguments on purpose: each set is
 * bound to the one order the caller was authorised for, so no prompt can make
 * the model read somebody else's order.
 */
export const TOOL_DECLARATIONS = [
  { name: 'get_order', description: 'Current status, payment status, total, and expected delivery time of the order.' },
  { name: 'get_rider_location', description: 'Whether a rider is assigned, how far they are, and when they last reported a position.' },
  { name: 'get_order_timeline', description: 'Every status change of the order with its time.' },
  { name: 'get_delay_analysis', description: 'Whether the order is late, by how many minutes, and why. Use for any question about delay.' },
];

export type ToolName = 'get_order' | 'get_rider_location' | 'get_order_timeline' | 'get_delay_analysis';

export async function delayContext(o: OrderRow) {
  const [missed, ping] = await Promise.all([
    pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED', 'DECLINED')`, [o.id]),
    o.rider_id ? getLastPing(o.rider_id).catch(() => null) : null,
  ]);
  return { missedOffers: missed.rows[0].n, riderLastSeen: ping?.last_seen ?? null };
}

export function supportTools(o: OrderRow): Record<ToolName, () => Promise<Record<string, unknown>>> {
  return {
    async get_order() {
      const v = trackingView(o, await riderState(o));
      return {
        status: o.status,
        status_meaning: statusMeaning(o),
        payment_status: o.payment_status,
        total: o.total,
        rider_assigned: o.rider_id !== null,
        minutes_to_delivery: v.eta_minutes,
        expected_at: time(v.eta_at),
        delivered_at: time(o.delivered_at),
        cancel_reason: o.cancel_reason,
      };
    },
    async get_rider_location() {
      if (!o.rider_id) return { rider_assigned: false };
      const rider = await riderState(o);
      const { location } = rider;
      const v = trackingView(o, rider);
      return {
        rider_assigned: true,
        heading_to: o.status === 'PICKED_UP' ? 'customer' : o.status === 'READY' ? 'restaurant, then customer' : null,
        km_to_restaurant: location && o.status === 'READY' ? km(location, { lat: o.pickup_lat, lng: o.pickup_lng }) : null,
        km_to_customer: location ? km(location, { lat: o.drop_lat, lng: o.drop_lng }) : null,
        minutes_to_delivery: v.eta_minutes,
        last_position_at: time(location?.at ?? null),
      };
    },
    async get_order_timeline() {
      const { rows } = await pool.query<{ from_status: string | null; to_status: string; at: Date }>(
        'SELECT from_status, to_status, at FROM order_events WHERE order_id = $1 ORDER BY at, id',
        [o.id],
      );
      return {
        changes: rows.filter((r) => r.from_status !== r.to_status).map((r) => ({ status: r.to_status, at: time(r.at) })),
        paid_at: time(o.paid_at),
        rider_assigned_at: time(o.assigned_at),
      };
    },
    async get_delay_analysis() {
      const [ctx, rider] = await Promise.all([delayContext(o), riderState(o)]);
      const a = analyzeDelay(o, ctx, trackingView(o, rider));
      return { ...a, promised_at: time(a.promised_at) };
    },
  };
}
