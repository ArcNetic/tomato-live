import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { assertSelfOrAdmin, authenticate, requireRole } from '../auth/auth.js';
import { pool, withTx } from '../db/pool.js';
import { acceptOffer, declineOffer, pendingOffers } from '../dispatch/offers.js';
import { ZONE_KM, zoneSurge } from '../dispatch/surge.js';
import { conflict, notFound } from '../errors.js';
import { wakeDispatcher } from '../lib/events.js';
import { normalizePoint } from '../lib/normalize.js';
import { enqueueDispatch, getOrder, toOrderJson } from '../orders/service.js';
import { getLastPing, nearestRiders, recordPositions } from './location.js';

const secured = [{ bearerAuth: [] }];
const riderParams = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });

// Redis GEO (Web Mercator) supports latitudes up to about 85 degrees.
const locationBody = z
  .object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) })
  .meta({ example: { lat: 19.0761, lng: 72.8775 } });

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Location ping (send every 5 seconds)',
        description: 'Stores the latest position and marks the rider online. A rider silent for 60 seconds is offline and gets no offers.',
        security: secured,
        params: riderParams,
        body: locationBody,
      },
      preValidation: async (req) => {
        req.body = normalizePoint(req.body) as typeof req.body;
      },
    },
    async (req) => {
      assertSelfOrAdmin(req, req.params.id);
      await recordPositions([{ id: req.params.id, ...req.body }]);
      return { ok: true, online: true };
    },
  );

  app.get(
    '/api/riders/:id',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: { tags: ['riders'], summary: 'Rider state: online, last position, load', security: secured, params: riderParams },
    },
    async (req) => {
      assertSelfOrAdmin(req, req.params.id);
      const { rows } = await pool.query<{ capacity: number; active_load: number }>(
        'SELECT capacity, active_load FROM riders WHERE user_id = $1',
        [req.params.id],
      );
      if (!rows[0]) throw notFound('Rider');
      const ping = await getLastPing(req.params.id);
      return {
        id: req.params.id,
        online: ping?.online ?? false,
        last_seen: ping?.last_seen ?? null,
        location: ping ? { lat: ping.lat, lng: ping.lng } : null,
        ...rows[0],
      };
    },
  );

  app.get(
    '/api/riders/nearby',
    {
      onRequest: requireRole('restaurant', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Online riders near a point, nearest first',
        security: secured,
        querystring: z.object({
          lat: z.coerce.number().min(-85).max(85),
          lng: z.coerce.number().min(-180).max(180),
          radius_km: z.coerce.number().positive().max(50).default(5),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
      },
    },
    async (req) => {
      const { lat, lng, radius_km, limit } = req.query;
      const riders = await nearestRiders({ lat, lng }, radius_km, limit);
      return { riders: riders.map((r) => ({ id: r.id, distance_km: r.distanceKm })) };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Open offers for this rider',
        description: 'Returns {"offers":[{"offer_id","order_id"}]}. Expired offers are not listed.',
        security: secured,
        params: riderParams,
      },
    },
    async (req) => {
      assertSelfOrAdmin(req, req.params.id);
      return { offers: await pendingOffers(req.params.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer within 30 seconds',
        description: 'No body needed. A late accept returns 409 OFFER_EXPIRED; the order has already moved to the next rider.',
        security: secured,
        params: offerParams,
      },
    },
    async (req) => {
      assertSelfOrAdmin(req, req.params.id);
      const order = await acceptOffer(req.params.offerId, req.user);
      return { offer_id: req.params.offerId, order_id: order.id, status: 'ACCEPTED', order: toOrderJson(order) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      onRequest: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Decline an offer so it moves on immediately',
        security: secured,
        params: offerParams,
      },
    },
    async (req) => {
      assertSelfOrAdmin(req, req.params.id);
      await declineOffer(req.params.offerId, req.params.id);
      return { offer_id: req.params.offerId, status: 'DECLINED' };
    },
  );

  app.get(
    '/api/surge',
    {
      onRequest: authenticate,
      schema: {
        tags: ['dispatch'],
        summary: 'Surge level around a point: waiting orders against free rider slots within 5 km',
        security: secured,
        querystring: z.object({ lat: z.coerce.number().min(-85).max(85), lng: z.coerce.number().min(-180).max(180) }),
      },
    },
    async (req) => zoneSurge(pool, req.query, await nearestRiders(req.query, ZONE_KM)),
  );

  app.post(
    '/api/admin/orders/:id/redispatch',
    {
      onRequest: requireRole('admin'),
      schema: {
        tags: ['admin'],
        summary: 'Search for a rider again after the dispatcher gave up',
        security: secured,
        params: riderParams,
      },
    },
    async (req) => {
      await withTx(async (c) => {
        await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
        const order = await getOrder(c, req.params.id);
        if (!order) throw notFound('Order');
        const live = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
        if (order.status !== 'READY' || order.rider_id || live.rowCount) {
          throw conflict('NOT_DISPATCHABLE', 'Only READY orders with no rider and no open offer can be dispatched');
        }
        await enqueueDispatch(c, order.id, true);
      });
      wakeDispatcher();
      return { order_id: req.params.id, queued: true };
    },
  );
};
