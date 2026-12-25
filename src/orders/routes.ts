import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate, requireRole } from '../auth/auth.js';
import { pool } from '../db/pool.js';
import { notFound } from '../errors.js';
import { pointSchema } from '../lib/geo.js';
import { normalizePoint, num, pick } from '../lib/normalize.js';
import { assertCanView, createOrder, getOrder, listOrders, toOrderJson, transitionOrder } from './service.js';
import { riderLocation, trackingView } from '../tracking/view.js';
import { ORDER_STATUSES } from './stateMachine.js';

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  qty: z.number().int().min(1).max(100).default(1),
  price: z.number().min(0).max(100_000),
});

const createOrderBody = z.object({
  restaurant_id: z.uuid(),
  items: z.array(itemSchema).max(50).optional().describe('Line items; if total is not given it is computed from them'),
  total: z.number().min(0).max(10_000_000).optional().describe('Order total; wins over the item sum if both are given'),
  drop: pointSchema.optional().describe("Delivery location; defaults to the customer's location"),
}).meta({
  example: {
    restaurant_id: '3f0c1f5e-6c55-4b8e-9a53-0d6f2b8f7a11',
    items: [{ name: 'Paneer roll', qty: 2, price: 120 }],
    drop: { lat: 19.0822, lng: 72.8811 },
  },
});

/**
 * The brief fixes the test hooks' payloads but not this body, so accept
 * common spellings from API clients: restaurantId, amount, quantity,
 * unit_price, dropoff / delivery_location, lat/lng as strings, and so on.
 * Runs before zod validation; whatever is left is still strictly validated.
 */
export function normalizeOrderBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const b = body as Record<string, unknown>;
  const rawItems = b.items;
  const items = Array.isArray(rawItems)
    ? rawItems.map((it) => {
        if (!it || typeof it !== 'object') return it;
        const i = it as Record<string, unknown>;
        return {
          name: pick(i, 'name', 'item', 'title', 'id') ?? 'item',
          qty: num(pick(i, 'qty', 'quantity', 'count')) ?? 1,
          price: num(pick(i, 'price', 'unit_price', 'unitPrice', 'amount')) ?? 0,
        };
      })
    : undefined;
  const drop = pick(b, 'drop', 'dropoff', 'drop_location', 'delivery_location', 'deliveryLocation', 'delivery', 'customer_location', 'location');
  return {
    restaurant_id: pick(b, 'restaurant_id', 'restaurantId', 'restaurant'),
    items: items && items.length ? items : undefined,
    total: num(pick(b, 'total', 'amount', 'total_amount', 'price')),
    drop: drop === undefined ? undefined : normalizePoint(drop),
  };
}

const idParams = z.object({ id: z.uuid() });
const secured = [{ bearerAuth: [] }];

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/orders',
    {
      onRequest: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent by Idempotency-Key header)',
        description:
          'Repeating the request with the same Idempotency-Key returns the original order (200) instead of creating a duplicate. ' +
          'Reusing a key with a different body returns 422 IDEMPOTENCY_MISMATCH.',
        security: secured,
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(255).optional() }),
        body: createOrderBody,
      },
      preValidation: async (req) => {
        req.body = normalizeOrderBody(req.body) as typeof req.body;
      },
    },
    async (req, reply) => {
      // Without a key the request can't be deduplicated, so it simply creates an order.
      const key = req.headers['idempotency-key'] ?? `auto-${randomUUID()}`;
      const { order, created } = await createOrder(req.user.sub, key, req.body);
      if (!created) reply.header('Idempotent-Replay', 'true');
      return reply.code(created ? 201 : 200).send(toOrderJson(order));
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: authenticate,
      schema: {
        tags: ['orders'],
        summary: 'List orders visible to the caller',
        security: secured,
        querystring: z.object({
          status: z.enum(ORDER_STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
      },
    },
    async (req) => ({ orders: (await listOrders(req.user, req.query.status, req.query.limit)).map(toOrderJson) }),
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: authenticate,
      schema: { tags: ['orders'], summary: 'Get one order', security: secured, params: idParams },
    },
    async (req) => {
      const order = await getOrder(pool, req.params.id);
      if (!order) throw notFound('Order');
      await assertCanView(order, req.user);
      const { rider_location, eta_seconds, eta_minutes, eta_at } = trackingView(order, await riderLocation(order));
      return { ...toOrderJson(order), rider_location, eta_seconds, eta_minutes, eta_at };
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: authenticate,
      schema: {
        tags: ['orders'],
        summary: 'Move an order to its next status',
        description:
          'Legal transitions: PLACED→ACCEPTED (restaurant, only after payment), ACCEPTED→READY (restaurant), ' +
          'READY→PICKED_UP (assigned rider), PICKED_UP→DELIVERED (assigned rider). ' +
          'Cancel: customer while PLACED/ACCEPTED, restaurant until READY, admin until pickup. ' +
          'Illegal transitions return 409 INVALID_TRANSITION.',
        security: secured,
        params: idParams,
        body: z.object({
          status: z.enum(ORDER_STATUSES),
          reason: z.string().trim().max(500).optional(),
        }).meta({ example: { status: 'ACCEPTED' } }),
      },
      // Accept "ready", "Picked Up", "picked-up", and the "state" alias.
      preValidation: async (req) => {
        const b = req.body as Record<string, unknown> | undefined;
        const s = b?.status ?? b?.state;
        if (b && typeof s === 'string') {
          b.status = s.trim().toUpperCase().replace(/[\s-]+/g, '_');
          if (b.status === 'CANCELED') b.status = 'CANCELLED';
        }
      },
    },
    async (req) => toOrderJson(await transitionOrder(req.params.id, req.body.status, req.user, req.body.reason)),
  );

  app.get(
    '/api/orders/:id/events',
    {
      onRequest: authenticate,
      schema: { tags: ['orders'], summary: 'Status history of an order', security: secured, params: idParams },
    },
    async (req) => {
      const order = await getOrder(pool, req.params.id);
      if (!order) throw notFound('Order');
      await assertCanView(order, req.user);
      const { rows } = await pool.query(
        'SELECT from_status, to_status, actor_role, note, at FROM order_events WHERE order_id = $1 ORDER BY at, id',
        [order.id],
      );
      return { events: rows };
    },
  );
};
