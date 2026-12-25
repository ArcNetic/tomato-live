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
  /** Road distance the rider still has to cover to this customer, other stops included; null until a rider is assigned. */
  distance_km: number | null;
}

type Stops = Pick<OrderRow, 'id' | 'status' | 'pickup_lat' | 'pickup_lng' | 'drop_lat' | 'drop_lng'>;
type EtaOrder = Stops & Pick<OrderRow, 'rider_id' | 'accepted_at'>;
/** Another order the same rider is working on: READY (not collected yet) or PICKED_UP. */
export type OtherOrder = Stops;

const roadKm = (a: Point, b: Point) => haversineKm(a, b) * ROAD_FACTOR;
const driveSec = (km: number) => (km / SPEED_KMH) * 3600;
const pickupOf = (o: Stops): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
const dropOf = (o: Stops): Point => ({ lat: o.drop_lat, lng: o.drop_lng });

/**
 * The rider's way to this order's customer, including stops for their other
 * orders. We can't know the route a rider will choose, so assume they always go
 * to the nearest next stop: a restaurant they still have to collect from, or
 * the customer of an order they have collected. With one order that is simply
 * restaurant, then customer.
 */
function routeToCustomer(o: EtaOrder, from: Point, others: OtherOrder[]): { km: number; sec: number } {
  // Sorted by id, so two equally near customers are not both told they're first.
  const open = [o, ...others]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((order) => ({ order, collected: order.status === 'PICKED_UP' }));
  let at = from;
  let km = 0;
  let stopSec = 0;
  for (;;) {
    const stops = open.map((s) => {
      const point = s.collected ? dropOf(s.order) : pickupOf(s.order);
      return { s, point, km: roadKm(at, point) };
    });
    const next = stops.reduce((a, b) => (b.km < a.km ? b : a));
    km += next.km;
    at = next.point;
    if (!next.s.collected) {
      next.s.collected = true;
      stopSec += HANDOVER_SEC;
    } else {
      stopSec += DOORSTEP_SEC;
      if (next.s.order === o) return { km, sec: driveSec(km) + stopSec };
      open.splice(open.indexOf(next.s), 1);
    }
  }
}

/**
 * Time until delivery, from where the order is right now:
 *   PLACED, ACCEPTED       cooking left + finding a rider + restaurant -> customer
 *   READY, no rider        finding a rider + restaurant -> customer
 *   READY, rider assigned  rider -> restaurant + handover + restaurant -> customer
 *   PICKED_UP              rider -> customer
 * Once a rider is assigned, stops for their other orders on the way are included.
 * Each one ends with a short doorstep handover. DELIVERED and CANCELLED have no ETA.
 */
export function computeEta(o: EtaOrder, rider: Point | null, others: OtherOrder[] = [], nowMs = Date.now()): Eta | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;

  let sec: number;
  let distance: number | null = null;
  if (o.status === 'PICKED_UP' || (o.status === 'READY' && o.rider_id)) {
    // Position unknown: count from the restaurant.
    const route = routeToCustomer(o, rider ?? pickupOf(o), others);
    distance = route.km;
    sec = route.sec;
  } else {
    sec = FIND_RIDER_SEC + driveSec(roadKm(pickupOf(o), dropOf(o))) + DOORSTEP_SEC;
    if (o.status !== 'READY') {
      const cooked = o.accepted_at ? (nowMs - o.accepted_at.getTime()) / 1000 : 0;
      sec += Math.max(MIN_PREP_LEFT_SEC, PREP_SEC - cooked);
    }
  }
  return {
    eta_seconds: Math.round(sec),
    eta_minutes: Math.ceil(sec / 60),
    eta_at: new Date(nowMs + sec * 1000).toISOString(),
    distance_km: distance === null ? null : Math.round(distance * 100) / 100,
  };
}
