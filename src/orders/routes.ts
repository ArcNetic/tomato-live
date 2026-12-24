import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate, requireRole } from '../auth/auth.js';
import { pool } from '../db/pool.js';
import { notFound } from '../errors.js';
import { pointSchema } from '../lib/geo.js';
import { assertCanView, createOrder, getOrder, listOrders, toOrderJson, transitionOrder } from './service.js';
import { ORDER_STATUSES } from './stateMachine.js';

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  qty: z.number().int().min(1).max(100).default(1),
  price: z.number().min(0).max(100_000),
});

const createOrderBody = z
  .object({
    restaurant_id: z.uuid(),
    items: z.array(itemSchema).min(1).max(50).optional().describe('Line items; total is computed from them'),
    total: z.number().min(0).max(10_000_000).optional().describe('Used only when items are not given'),
    drop: pointSchema.optional().describe("Delivery location; defaults to the customer's location"),
  })
  .refine((b) => b.items !== undefined || b.total !== undefined, {
    message: 'Provide items or total',
    path: ['items'],
  });

const idParams = z.object({ id: z.uuid() });
const secured = [{ bearerAuth: [] }];

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/orders',
    {
      preHandler: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent by Idempotency-Key header)',
        description:
          'Repeating the request with the same Idempotency-Key returns the original order (200) instead of creating a duplicate. ' +
          'Reusing a key with a different body returns 422 IDEMPOTENCY_MISMATCH.',
        security: secured,
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(255) }),
        body: createOrderBody,
      },
    },
    async (req, reply) => {
      const { order, created } = await createOrder(req.user.sub, req.headers['idempotency-key'], req.body);
      if (!created) reply.header('Idempotent-Replay', 'true');
      return reply.code(created ? 201 : 200).send(toOrderJson(order));
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: authenticate,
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
      preHandler: authenticate,
      schema: { tags: ['orders'], summary: 'Get one order', security: secured, params: idParams },
    },
    async (req) => {
      const order = await getOrder(pool, req.params.id);
      if (!order) throw notFound('Order');
      await assertCanView(order, req.user);
      return toOrderJson(order);
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: authenticate,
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
        }),
      },
    },
    async (req) => toOrderJson(await transitionOrder(req.params.id, req.body.status, req.user, req.body.reason)),
  );

  app.get(
    '/api/orders/:id/events',
    {
      preHandler: authenticate,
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
