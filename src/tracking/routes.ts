import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate } from '../auth/auth.js';
import { pool } from '../db/pool.js';
import { notFound } from '../errors.js';
import { assertCanView, getOrder, type OrderRow } from '../orders/service.js';
import { keys } from '../redis.js';
import { closeSubscriber, subscribe } from './subscriber.js';
import { isRiderOnOrder, riderLocation, trackingView, type RiderLocation } from './view.js';

const HEARTBEAT_MS = 15_000;
const MAX_BUFFERED_BYTES = 256 * 1024;

const isFinal = (o: OrderRow) => o.status === 'DELIVERED' || o.status === 'CANCELLED';

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  const openStreams = new Set<() => void>();
  // Open streams would otherwise keep the server from shutting down on deploys.
  app.addHook('preClose', async () => {
    for (const close of openStreams) close();
  });
  app.addHook('onClose', async () => closeSubscriber());

  app.get(
    '/api/orders/:id/track',
    {
      onRequest: authenticate,
      schema: {
        tags: ['tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'Send the JWT in the Authorization header or as ?token=. Events: snapshot (on connect), payment, status, assigned, ' +
          'location (every rider ping) and eta. Every event has the same JSON data: ' +
          '{"type","order_id","status","payment_status","rider_id","rider_location":{"lat","lng","at"},' +
          '"eta_seconds","eta_minutes","eta_at","distance_km"}. The stream ends after DELIVERED or CANCELLED.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ token: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const found = await getOrder(pool, req.params.id);
      if (!found) throw notFound('Order');
      await assertCanView(found, req.user);
      // EventSource reconnects when a stream ends; 204 tells it to stop.
      if (isFinal(found) && req.headers['last-event-id']) return reply.code(204).send();

      let order = found;
      let location: RiderLocation | null = null;
      let lastEtaMinutes: number | null = null;
      let started = false; // true once the snapshot is sent
      let closed = false;
      let stopRider: (() => void) | undefined;
      let watchedRider: string | null = null;
      let heartbeat: NodeJS.Timeout | undefined;
      const res = reply.raw;

      const send = (type: string) => {
        if (closed) return;
        const view = trackingView(order, location);
        lastEtaMinutes = view.eta_minutes;
        res.write(`id: ${Date.now()}\nevent: ${type}\ndata: ${JSON.stringify({ type, ...view })}\n\n`);
        if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy(); // client stopped reading
      };

      /** Follow the assigned rider's pings; stop when the order ends. */
      const followRider = async () => {
        const riderId = isRiderOnOrder(order) ? order.rider_id : null;
        if (riderId === watchedRider) return;
        stopRider?.();
        stopRider = undefined;
        watchedRider = riderId;
        location = null;
        if (!riderId) return;
        const stop = await subscribe(keys.riderChannel(riderId), (message) => {
          location = JSON.parse(message) as RiderLocation;
          if (started) send('location');
        });
        if (closed || watchedRider !== riderId) return stop();
        stopRider = stop;
        location ??= await riderLocation(order);
      };

      // Order events only say that something changed. The current state is
      // always read from the database, one event at a time and in order.
      let queue: Promise<void> = Promise.resolve();
      const onOrderEvent = (message: string) => {
        const { type } = JSON.parse(message) as { type: string };
        queue = queue
          .then(async () => {
            if (closed) return;
            order = (await getOrder(pool, order.id)) ?? order;
            await followRider();
            send(type);
            if (isFinal(order)) close();
          })
          .catch((err) => {
            req.log.error({ err }, 'tracking stream failed');
            close(); // the client reconnects and gets a fresh snapshot
          });
      };

      let stopOrder: (() => void) | undefined;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        stopOrder?.();
        stopRider?.();
        openStreams.delete(close);
        res.end();
      };

      // Subscribe BEFORE reading the snapshot. The other way round, a change
      // between the two steps would be lost.
      const early: string[] = [];
      stopOrder = await subscribe(keys.orderChannel(order.id), (m) => (started ? onOrderEvent(m) : early.push(m)));
      try {
        order = (await getOrder(pool, order.id)) ?? order;
        await followRider();
      } catch (err) {
        stopOrder();
        stopRider?.();
        throw err;
      }

      reply.hijack();
      res.on('close', close);
      openStreams.add(close);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no', // proxies must not hold events back
      });
      if (res.destroyed) return close();
      res.write('retry: 3000\n\n');
      send('snapshot');
      started = true;
      if (isFinal(order)) return close();
      early.forEach(onOrderEvent);

      // Keeps proxies from closing an idle stream, and lets the ETA count down
      // while the food is cooking and no rider is moving.
      heartbeat = setInterval(() => {
        if (trackingView(order, location).eta_minutes !== lastEtaMinutes) send('eta');
        else res.write(': ping\n\n');
      }, HEARTBEAT_MS);
    },
  );
};
