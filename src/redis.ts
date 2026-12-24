import { Redis } from 'ioredis';
import { config } from './config.js';

// Main connection for commands (GEOADD, GEOSEARCH, PUBLISH, ...).
// A connection in subscribe mode can't run other commands, so the realtime
// gateway creates its own subscriber connection with redis.duplicate().
export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

// Key names live in one place so they are easy to find and explain.
export const keys = {
  riderGeo: 'riders:geo', // GEO set: rider_id -> position
  riderLastSeen: 'riders:last_seen', // sorted set: rider_id -> unix ms of last ping
  orderChannel: (orderId: string) => `order:${orderId}`, // pub/sub for tracking
};
