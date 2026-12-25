import { haversineKm, type Point } from '../lib/geo.js';

/** Pure rules for choosing a rider: batching and surge. No database, so easy to test and explain. */

export interface Leg {
  pickup: Point;
  drop: Point;
}

export interface BatchRules {
  /** Restaurants of the two orders may be this far apart. */
  maxPickupGapKm: number;
  /** Extra ride compared with delivering only the longer of the two orders. */
  maxDetourKm: number;
  /** The batching rider may be this much further away than the nearest free rider. */
  maxExtraDistanceKm: number;
}

const NORMAL: BatchRules = { maxPickupGapKm: 1, maxDetourKm: 1.5, maxExtraDistanceKm: 1 };
/** With too few riders, fuller trips are worth a longer detour. */
const DURING_SURGE: BatchRules = { maxPickupGapKm: 1.5, maxDetourKm: 3, maxExtraDistanceKm: 2 };

/** Shortest trip that collects both orders and then delivers both, starting at the first restaurant. */
export function batchDetourKm(a: Leg, b: Leg): number {
  const trip = (first: Leg, second: Leg) =>
    haversineKm(first.pickup, second.pickup) +
    Math.min(
      haversineKm(second.pickup, a.drop) + haversineKm(a.drop, b.drop),
      haversineKm(second.pickup, b.drop) + haversineKm(b.drop, a.drop),
    );
  const alone = Math.max(haversineKm(a.pickup, a.drop), haversineKm(b.pickup, b.drop));
  return Math.min(trip(a, b), trip(b, a)) - alone;
}

/** Are the two orders on one route? */
export const canBatch = (a: Leg, b: Leg, rules: BatchRules) =>
  haversineKm(a.pickup, b.pickup) <= rules.maxPickupGapKm && batchDetourKm(a, b) <= rules.maxDetourKm;

export interface Candidate {
  riderId: string;
  distanceKm: number;
  /** The one order this rider holds and hasn't collected yet, if any. */
  holding?: Leg & { orderId: string };
}

/**
 * Candidates arrive in order of preference (nearest first). A rider already
 * going to a restaurant on the same route moves to the front, unless the
 * nearest rider is clearly closer. Everyone else keeps their place.
 */
export function preferBatching(candidates: Candidate[], order: Leg, surge: boolean): (Candidate & { batchedWith?: string })[] {
  if (!candidates.length) return [];
  const rules = surge ? DURING_SURGE : NORMAL;
  const limit = Math.min(...candidates.map((c) => c.distanceKm)) + rules.maxExtraDistanceKm;
  const marked = candidates.map((c) => ({
    ...c,
    batchedWith: c.holding && canBatch(c.holding, order, rules) ? c.holding.orderId : undefined,
  }));
  const best = marked.find((c) => c.batchedWith && c.distanceKm <= limit);
  return best ? [best, ...marked.filter((c) => c !== best)] : marked;
}

export interface SurgeLevel {
  surge: boolean;
  /** 1.0 to 2.0: shown to riders and customers, for example to raise the delivery fee. */
  multiplier: number;
}

const SURGE_RATIO = 1.5;

/** Surge: at least 1.5 orders are waiting for every free rider slot nearby (and more than two orders). */
export function surgeLevel(waitingOrders: number, freeSlots: number): SurgeLevel {
  const ratio = waitingOrders / Math.max(freeSlots, 1);
  if (waitingOrders <= 2 || ratio < SURGE_RATIO) return { surge: false, multiplier: 1 };
  return { surge: true, multiplier: Math.min(2, Math.round((1 + (ratio - 1) * 0.4) * 10) / 10) };
}
