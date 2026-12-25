import { Redis } from 'ioredis';
import { config } from './config.js';

// Main connection for commands (GEOADD, GEOSEARCH, PUBLISH, ...).
// A connection in subscribe mode can't run other commands, so the realtime
// gateway creates its own subscriber connection with redis.duplicate().
export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

// Without a listener ioredis prints "Unhandled error event" on every retry.
// Log once per distinct message instead of flooding the logs.
let lastRedisError = '';
redis.on('error', (err) => {
  if (err.message !== lastRedisError) {
    lastRedisError = err.message;
    console.error(`[redis] ${err.message}`);
  }
});
redis.on('ready', () => {
  if (lastRedisError) console.log('[redis] reconnected');
  lastRedisError = '';
});

// Key names live in one place so they are easy to find and explain.
export const keys = {
  riderGeo: 'riders:geo', // GEO set: online rider_id -> position (nearest-rider search)
  riderLastSeen: 'riders:last_seen', // sorted set: online rider_id -> unix ms of last ping
  riderLastPing: 'riders:last_ping', // hash: rider_id -> {lat,lng,at}; kept after going offline
  orderChannel: (orderId: string) => `order:${orderId}`, // pub/sub: status changes
  riderChannel: (riderId: string) => `rider:${riderId}:location`, // pub/sub: live position
  riderOrdersChannel: (riderId: string) => `rider:${riderId}:orders`, // pub/sub: one of the rider's orders changed
};
