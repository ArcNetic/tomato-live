import { config } from '../config.js';
import { bus } from '../lib/events.js';
import type { Point } from '../lib/geo.js';
import { keys, redis } from '../redis.js';

/**
 * Rider positions live only in Redis, never in Postgres:
 *  - GEOADD is an in-memory O(log N) write that overwrites the old position, so
 *    storage stays at one entry per rider however often they ping.
 *  - All commands for a ping go in one pipeline: a single network round trip.
 */
const offlineCutoff = () => Date.now() - config.RIDER_OFFLINE_SEC * 1000;

/** Store the latest position of one or many riders and mark them online. */
export async function recordPositions(riders: (Point & { id: string })[]) {
  const now = Date.now();
  const pipe = redis.pipeline();
  pipe.geoadd(keys.riderGeo, ...riders.flatMap((r) => [r.lng, r.lat, r.id]));
  pipe.zadd(keys.riderLastSeen, ...riders.flatMap((r) => [now, r.id]));
  pipe.hset(keys.riderLastPing, ...riders.flatMap((r) => [r.id, JSON.stringify({ lat: r.lat, lng: r.lng, at: now })]));
  // Tell customers who are tracking this rider's orders.
  for (const r of riders) {
    pipe.publish(keys.riderChannel(r.id), JSON.stringify({ lat: r.lat, lng: r.lng, at: new Date(now).toISOString() }));
  }
  // exec() resolves even when commands fail; each result is [error, value].
  const failed = ((await pipe.exec()) ?? []).find(([err]) => err);
  if (failed) throw failed[0];
  bus.emit('rider:ping');
}

export interface LastPing extends Point {
  last_seen: Date;
  online: boolean;
}

/** Last known position, also for riders who have gone offline. */
export async function getLastPing(riderId: string): Promise<LastPing | null> {
  const raw = await redis.hget(keys.riderLastPing, riderId);
  if (!raw) return null;
  const p = JSON.parse(raw) as Point & { at: number };
  return { lat: p.lat, lng: p.lng, last_seen: new Date(p.at), online: p.at > offlineCutoff() };
}

/**
 * Offline riders are removed from the search index right before each search.
 * That makes offline detection exact at the moment it matters, with no
 * background sweeper. A Lua script runs atomically, so a rider who pings at
 * the same moment can't be removed by mistake.
 */
const NEAREST_SCRIPT = `
while true do
  local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
  if #stale == 0 then break end
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
end
return redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[2], ARGV[3],
                  'BYRADIUS', ARGV[4], 'km', 'ASC', 'COUNT', ARGV[5], 'WITHDIST')`;

export interface NearbyRider {
  id: string;
  distanceKm: number;
}

/** Online riders within radiusKm of a point, nearest first. */
export async function nearestRiders(from: Point, radiusKm: number, limit = 300): Promise<NearbyRider[]> {
  const rows = (await redis.eval(
    NEAREST_SCRIPT, 2, keys.riderGeo, keys.riderLastSeen,
    offlineCutoff(), from.lng, from.lat, radiusKm, limit,
  )) as [string, string][];
  return rows.map(([id, dist]) => ({ id, distanceKm: Number(dist) }));
}

export async function onlineRiderCount(): Promise<number> {
  return redis.zcount(keys.riderLastSeen, `(${offlineCutoff()}`, '+inf');
}
