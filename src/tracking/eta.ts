import { haversineKm, type Point } from '../lib/geo.js';
import type { OrderRow } from '../orders/service.js';

const SPEED_KMH = 20; // average for a two-wheeler in city traffic
const ROAD_FACTOR = 1.3; // roads are longer than the straight line
const PREP_SEC = 15 * 60; // cooking time, counted from acceptance
const MIN_PREP_LEFT_SEC = 2 * 60; // running late: never promise "now" while still cooking
const FIND_RIDER_SEC = 7 * 60; // no rider yet: find one, reach the restaurant, collect. Better too long than too short.
const HANDOVER_SEC = 60; // collecting the food at the restaurant
const DOORSTEP_SEC = 30; // handing it over; also keeps the ETA above zero until it's delivered

export interface Eta {
  eta_seconds: number;
  eta_minutes: number;
  eta_at: string;
  /** Road distance the rider still has to cover; null until a rider is assigned. */
  distance_km: number | null;
}

type EtaOrder = Pick<
  OrderRow,
  'status' | 'rider_id' | 'accepted_at' | 'pickup_lat' | 'pickup_lng' | 'drop_lat' | 'drop_lng'
>;

const roadKm = (a: Point, b: Point) => haversineKm(a, b) * ROAD_FACTOR;
const driveSec = (km: number) => (km / SPEED_KMH) * 3600;

/**
 * Time until delivery, from where the order is right now:
 *   PLACED, ACCEPTED       cooking left + finding a rider + restaurant -> customer
 *   READY, no rider        finding a rider + restaurant -> customer
 *   READY, rider assigned  rider -> restaurant + handover + restaurant -> customer
 *   PICKED_UP              rider -> customer
 * Each one ends with a short doorstep handover. DELIVERED and CANCELLED have no ETA.
 */
export function computeEta(o: EtaOrder, rider: Point | null, nowMs = Date.now()): Eta | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const lastLeg = roadKm(pickup, drop);

  let sec: number;
  let distance: number | null = null;
  if (o.status === 'PICKED_UP') {
    distance = rider ? roadKm(rider, drop) : lastLeg;
    sec = driveSec(distance);
  } else if (o.status === 'READY' && o.rider_id) {
    distance = (rider ? roadKm(rider, pickup) : 0) + lastLeg;
    sec = driveSec(distance) + HANDOVER_SEC;
  } else {
    sec = FIND_RIDER_SEC + driveSec(lastLeg);
    if (o.status !== 'READY') {
      const cooked = o.accepted_at ? (nowMs - o.accepted_at.getTime()) / 1000 : 0;
      sec += Math.max(MIN_PREP_LEFT_SEC, PREP_SEC - cooked);
    }
  }
  sec += DOORSTEP_SEC;
  return {
    eta_seconds: Math.round(sec),
    eta_minutes: Math.ceil(sec / 60),
    eta_at: new Date(nowMs + sec * 1000).toISOString(),
    distance_km: distance === null ? null : Math.round(distance * 100) / 100,
  };
}
