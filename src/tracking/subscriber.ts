import type { Redis } from 'ioredis';
import { redis } from '../redis.js';

/**
 * Fan-out from Redis pub/sub to the open tracking streams.
 * One Redis connection serves every stream. Each channel is subscribed once,
 * when its first listener arrives, and dropped when its last one leaves.
 * Pub/sub lets a ping handled by one API instance reach a customer connected
 * to another. ioredis re-subscribes by itself after a reconnect.
 */
type Listener = (message: string) => void;

let conn: Redis | undefined;
const channels = new Map<string, { listeners: Set<Listener>; ready: Promise<unknown> }>();

function connection(): Redis {
  if (!conn) {
    conn = redis.duplicate();
    conn.on('error', () => {}); // the main connection already logs Redis errors
    conn.on('message', (channel, message) => {
      for (const listener of channels.get(channel)?.listeners ?? []) listener(message);
    });
  }
  return conn;
}

/** Resolves once Redis confirmed the subscription, so no later message is missed. */
export async function subscribe(channel: string, listener: Listener): Promise<() => void> {
  let entry = channels.get(channel);
  if (!entry) {
    entry = { listeners: new Set(), ready: connection().subscribe(channel) };
    channels.set(channel, entry);
  }
  const { listeners, ready } = entry;
  listeners.add(listener);

  const unsubscribe = () => {
    if (listeners.delete(listener) && listeners.size === 0) {
      channels.delete(channel);
      conn?.unsubscribe(channel).catch(() => {});
    }
  };
  try {
    await ready;
  } catch (err) {
    unsubscribe();
    throw err;
  }
  return unsubscribe;
}

export function closeSubscriber() {
  conn?.disconnect();
  conn = undefined;
  channels.clear();
}
