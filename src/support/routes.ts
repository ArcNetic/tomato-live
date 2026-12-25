import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticate, requireRole } from '../auth/auth.js';
import { pool } from '../db/pool.js';
import { notFound } from '../errors.js';
import { LIMITS } from '../lib/rateLimit.js';
import { isObj, pick } from '../lib/normalize.js';
import { assertCanView, getOrder, type OrderRow } from '../orders/service.js';
import { riderLocation, trackingView } from '../tracking/view.js';
import { analyzeDelay, type DelayAnalysis } from './delay.js';
import { answerQuestion } from './service.js';
import { delayContext } from './tools.js';

const secured = [{ bearerAuth: [] }];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function delayOf(o: OrderRow): Promise<DelayAnalysis> {
  const [ctx, location] = await Promise.all([delayContext(o), riderLocation(o)]);
  return analyzeDelay(o, ctx, trackingView(o, location));
}

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/support/ask',
    {
      config: LIMITS.support,
      onRequest: authenticate,
      schema: {
        tags: ['support'],
        summary: 'Ask about an order ("where is my order?", "why is it late?")',
        description:
          'An LLM answers using tool calls over real order data. The server checks the answer against that data and replaces it ' +
          'if it does not match. order_status and delay_reason always come from the database. ' +
          "Without order_id, an id inside the question is used, or else the customer's latest order.",
        security: secured,
        body: z
          .object({ order_id: z.uuid().optional(), question: z.string().trim().min(1).max(1000) })
          .meta({ example: { order_id: '3f0c1f5e-6c55-4b8e-9a53-0d6f2b8f7a11', question: 'Where is my order?' } }),
      },
      preValidation: async (req) => {
        if (!isObj(req.body)) return;
        req.body = {
          order_id: pick(req.body, 'order_id', 'orderId', 'order') ?? undefined,
          question: pick(req.body, 'question', 'message', 'text', 'query', 'prompt'),
        } as typeof req.body;
      },
    },
    async (req) => {
      const { question } = req.body;
      let id = req.body.order_id ?? question.match(UUID)?.[0];
      if (!id && req.user.role === 'customer') {
        const { rows } = await pool.query<{ id: string }>(
          `SELECT id FROM orders WHERE customer_id = $1
           ORDER BY (status IN ('DELIVERED', 'CANCELLED')), created_at DESC LIMIT 1`,
          [req.user.sub],
        );
        id = rows[0]?.id;
      }
      const order = id ? await getOrder(pool, id) : undefined;
      if (!order) throw notFound('Order');
      await assertCanView(order, req.user);
      return answerQuestion(order, question, (msg) => req.log.warn(msg));
    },
  );

  app.get(
    '/api/orders/:id/delay',
    {
      onRequest: authenticate,
      schema: { tags: ['support'], summary: 'Is this order late, and why', security: secured, params: z.object({ id: z.uuid() }) },
    },
    async (req) => {
      const order = await getOrder(pool, req.params.id);
      if (!order) throw notFound('Order');
      await assertCanView(order, req.user);
      return { order_id: order.id, status: order.status, ...(await delayOf(order)) };
    },
  );

  app.get(
    '/api/ops/delays',
    {
      onRequest: requireRole('admin', 'restaurant'),
      schema: {
        tags: ['support'],
        summary: 'Delayed active orders with a classified reason, for ops',
        description: 'Active orders of the last 24 hours. Admins see all of them, restaurants their own. Late orders come first.',
        security: secured,
      },
    },
    async (req) => {
      const { rows } = await pool.query<OrderRow>(
        `SELECT * FROM orders
         WHERE status NOT IN ('DELIVERED', 'CANCELLED') AND created_at > now() - interval '24 hours'
           AND ($1::uuid IS NULL OR restaurant_id = $1)
         ORDER BY created_at LIMIT 200`,
        [req.user.role === 'restaurant' ? req.user.sub : null],
      );
      const analysed: ({ order_id: string; status: string } & DelayAnalysis)[] = [];
      for (let i = 0; i < rows.length; i += 10) {
        analysed.push(...(await Promise.all(
          rows.slice(i, i + 10).map(async (o) => ({ order_id: o.id, status: o.status, ...(await delayOf(o)) })),
        )));
      }
      const delayed = analysed.filter((a) => a.reason !== 'ON_TIME').sort((a, b) => b.minutes_late - a.minutes_late);
      const by_reason: Record<string, number> = {};
      for (const d of delayed) by_reason[d.reason] = (by_reason[d.reason] ?? 0) + 1;
      return { active_orders: rows.length, delayed_orders: delayed.length, by_reason, orders: delayed };
    },
  );
};
