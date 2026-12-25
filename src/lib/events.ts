import { EventEmitter } from 'node:events';
import { keys, redis } from '../redis.js';

/**
 * In-process signals between modules of this single deployable.
 *  - 'dispatch:wake'  the dispatch worker should look at its queue now
 *  - 'rider:ping'     a rider just reported a position (so riders are online)
 * Durable state always lives in Postgres; these events are only nudges, so a
 * lost event can never lose work (the worker also recovers on boot).
 */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export function wakeDispatcher() {
  bus.emit('dispatch:wake');
}

/**
 * Publish an order update for live tracking subscribers.
 * Redis pub/sub means it also works if we ever run several API instances.
 * Fire-and-forget: tracking is best effort, it must never fail an API call.
 */
export function publishOrderEvent(orderId: string, type: string, data: Record<string, unknown>) {
  redis
    .publish(keys.orderChannel(orderId), JSON.stringify({ type, data, at: new Date().toISOString() }))
    .catch(() => {});
}
