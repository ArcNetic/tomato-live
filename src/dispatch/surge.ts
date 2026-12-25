import type { Db } from '../db/pool.js';
import type { Point } from '../lib/geo.js';
import type { NearbyRider } from '../riders/location.js';
import { surgeLevel, type SurgeLevel } from './strategy.js';

export const ZONE_KM = 5;

export interface ZoneSurge extends SurgeLevel {
  waiting_orders: number;
  free_slots: number;
}

/** Demand (READY orders without a rider) against supply (free slots of online riders) within 5 km. */
export async function zoneSurge(db: Db, at: Point, ridersInZone: NearbyRider[]): Promise<ZoneSurge> {
  const dLat = ZONE_KM / 111.2;
  const dLng = dLat / Math.cos((at.lat * Math.PI) / 180);
  const { rows } = await db.query<{ waiting: number; free: number }>(
    `SELECT (SELECT count(*)::int FROM orders
             WHERE status = 'READY' AND rider_id IS NULL AND dispatch_deadline > now()
               AND pickup_lat BETWEEN $1::float8 - $3::float8 AND $1::float8 + $3::float8
               AND pickup_lng BETWEEN $2::float8 - $4::float8 AND $2::float8 + $4::float8) AS waiting,
            (SELECT COALESCE(sum(capacity - active_load), 0)::int FROM riders WHERE user_id = ANY($5::uuid[])) AS free`,
    [at.lat, at.lng, dLat, dLng, ridersInZone.map((r) => r.id)],
  );
  const { waiting, free } = rows[0];
  return { ...surgeLevel(waiting, free), waiting_orders: waiting, free_slots: free };
}
