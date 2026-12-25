import { config } from '../config.js';
import type { OrderRow } from '../orders/service.js';
import { computeEta } from '../tracking/eta.js';
import { isRiderOnOrder } from '../tracking/view.js';

/**
 * Delay classification for ops. Plain rules over real timestamps, not an LLM:
 * the same order always gets the same reason, and it can be explained.
 */
export const DELAY_REASONS = {
  ON_TIME: 'the order is on time',
  PAYMENT_PENDING: 'the payment has not been confirmed yet',
  PAYMENT_FAILED: 'the payment failed',
  RESTAURANT_NOT_ACCEPTED: 'the restaurant took longer than usual to accept the order',
  RESTAURANT_SLOW: 'the restaurant took longer than usual to prepare the food',
  NO_RIDER_AVAILABLE: 'no delivery rider was free nearby',
  RIDERS_NOT_RESPONDING: 'riders who were offered the order did not take it',
  RIDER_SLOW_PICKUP: 'the rider took longer than usual to reach the restaurant',
  RIDER_OFFLINE: 'the rider has stopped sending their location',
  IN_TRANSIT_DELAY: 'the ride to the customer is taking longer than usual',
  LONGER_THAN_ESTIMATED: 'the delivery is taking longer than first estimated',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayAnalysis {
  reason: DelayReason;
  explanation: string;
  is_late: boolean;
  /** Minutes past the time promised when the order was placed; 0 if on time. */
  minutes_late: number;
  promised_at: string;
}

const LATE_AFTER_SEC = 60;
const STAGE_TOLERANCE_SEC = 5 * 60;

export interface DelayContext {
  /** Offers for this order that expired or were declined. */
  missedOffers: number;
  riderLastSeen: Date | null;
}

export function analyzeDelay(o: OrderRow, ctx: DelayContext, eta: { eta_seconds: number | null }, nowMs = Date.now()): DelayAnalysis {
  const created = o.created_at.getTime();
  const quoted = computeEta({ ...o, status: 'PLACED', rider_id: null, accepted_at: null }, null, [], created)!;
  const promised = created + quoted.eta_seconds * 1000;

  const result = (reason: DelayReason, lateSec = 0): DelayAnalysis => ({
    reason,
    explanation: DELAY_REASONS[reason],
    is_late: lateSec > LATE_AFTER_SEC,
    minutes_late: lateSec > LATE_AFTER_SEC ? Math.ceil(lateSec / 60) : 0,
    promised_at: new Date(promised).toISOString(),
  });
  if (o.status === 'CANCELLED') return result('ON_TIME');

  const finish = o.delivered_at?.getTime() ?? nowMs + (eta.eta_seconds ?? 0) * 1000;
  const lateSec = (finish - promised) / 1000;

  // How far each stage ran over its normal length. A stage still running is measured up to now.
  const over = (from: Date | null, to: Date | null, normalSec: number) =>
    from ? ((to?.getTime() ?? nowMs) - from.getTime()) / 1000 - normalSec : 0;
  const lastLeg = computeEta({ ...o, status: 'PICKED_UP' }, null, [], nowMs)!.eta_seconds;
  const stages: { reason: DelayReason; sec: number; tolerance: number }[] = [
    { reason: o.payment_status === 'FAILED' ? 'PAYMENT_FAILED' : 'PAYMENT_PENDING', sec: over(o.created_at, o.paid_at, 120), tolerance: 0 },
    { reason: 'RESTAURANT_NOT_ACCEPTED', sec: over(o.paid_at, o.accepted_at, 180), tolerance: 120 },
    { reason: 'RESTAURANT_SLOW', sec: over(o.accepted_at, o.ready_at, 15 * 60), tolerance: STAGE_TOLERANCE_SEC },
    { reason: ctx.missedOffers > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', sec: over(o.ready_at, o.assigned_at, 120), tolerance: 0 },
    { reason: 'RIDER_SLOW_PICKUP', sec: over(o.assigned_at, o.picked_up_at, 5 * 60), tolerance: STAGE_TOLERANCE_SEC },
    { reason: 'IN_TRANSIT_DELAY', sec: over(o.picked_up_at, o.delivered_at, lastLeg), tolerance: STAGE_TOLERANCE_SEC },
  ];

  if (o.payment_status === 'FAILED') return result('PAYMENT_FAILED', lateSec);
  if (isRiderOnOrder(o)) {
    const silentSec = ctx.riderLastSeen ? (nowMs - ctx.riderLastSeen.getTime()) / 1000 : Infinity;
    if (silentSec > config.RIDER_OFFLINE_SEC) return result('RIDER_OFFLINE', lateSec);
  }
  const worst = stages.reduce((a, b) => (b.sec > a.sec ? b : a));
  if (lateSec > LATE_AFTER_SEC) return result(worst.sec > 0 ? worst.reason : 'LONGER_THAN_ESTIMATED', lateSec);
  // Not late yet, but a stage is clearly stuck: ops should see it early.
  if (o.status !== 'DELIVERED' && worst.sec > worst.tolerance) return result(worst.reason);
  return result('ON_TIME');
}
