import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { withTx } from '../db/pool.js';
import { AppError, errorBody, notFound } from '../errors.js';
import { LIMITS } from '../lib/rateLimit.js';
import { publishOrderEvent } from '../lib/events.js';
import { afterTransition, applyTransition, insertEvent, type OrderRow } from '../orders/service.js';
import { verifySignature } from './signature.js';

const eventSchema = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(100),
  data: z.object({
    order_id: z.uuid(),
    amount: z.coerce.number().min(0).optional(),
  }),
});
type PaymentEvent = z.infer<typeof eventSchema>;

const cents = (n: number) => Math.round(n * 100);

/** Amount may arrive in rupees (450.00) or in paise (45000). Both are accepted. */
export function amountMatches(total: number, amount: number) {
  return cents(amount) === cents(total) || Math.round(amount) === cents(total);
}

type Outcome =
  | { duplicate: true }
  | { duplicate: false; order: OrderRow; transitioned: boolean };

/**
 * Process one verified event exactly once, in a single transaction:
 *  - lock the order row
 *  - INSERT the event id (PRIMARY KEY). If it already exists, it's a replay:
 *    stop with no side effects.
 *  - apply the effect (mark PAID, optional auto-accept)
 * If anything throws, the whole transaction rolls back, including the event-id
 * insert, so the provider can safely retry.
 */
async function processEvent(evt: PaymentEvent): Promise<Outcome> {
  return withTx(async (c) => {
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [evt.data.order_id]);
    let order = rows[0];
    if (!order) throw notFound('Order');

    const ins = await c.query(
      `INSERT INTO payment_events (event_id, order_id, type, amount) VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [evt.id, order.id, evt.type, evt.data.amount ?? null],
    );
    if (ins.rowCount === 0) return { duplicate: true };

    let transitioned = false;
    if (evt.type === 'payment.succeeded') {
      // total = 0 means the order was placed without prices; the payment sets it.
      const priced = order.total > 0;
      if (priced && evt.data.amount !== undefined && !amountMatches(order.total, evt.data.amount)) {
        throw new AppError(422, 'AMOUNT_MISMATCH', `Paid amount ${evt.data.amount} does not match order total ${order.total}`);
      }
      if (order.payment_status !== 'PAID') {
        const upd = await c.query<OrderRow>(
          `UPDATE orders SET payment_status = 'PAID', paid_at = now(),
                  total = CASE WHEN total = 0 AND $2::numeric IS NOT NULL THEN $2::numeric ELSE total END
           WHERE id = $1 RETURNING *`,
          [order.id, evt.data.amount ?? null],
        );
        order = upd.rows[0];
        await insertEvent(c, order.id, order.status, order.status, null, `Payment succeeded (${evt.id})`);
        if (config.AUTO_ACCEPT_ON_PAYMENT && order.status === 'PLACED') {
          order = await applyTransition(c, order, 'ACCEPTED', null, 'Auto-accepted after payment');
          transitioned = true;
        }
      }
    } else if (evt.type === 'payment.failed') {
      if (order.payment_status === 'PENDING') {
        const upd = await c.query<OrderRow>(
          `UPDATE orders SET payment_status = 'FAILED' WHERE id = $1 RETURNING *`,
          [order.id],
        );
        order = upd.rows[0];
        await insertEvent(c, order.id, order.status, order.status, null, `Payment failed (${evt.id})`);
      }
    }
    // Other event types are recorded (so replays are still caught) but have no effect.
    return { duplicate: false, order, transitioned };
  });
}

/**
 * Encapsulated plugin: the raw-body parser below applies ONLY to this route.
 * The signature is computed over the exact bytes received. Re-serialising
 * parsed JSON could change spacing or key order and break verification.
 */
export const paymentRoutes: FastifyPluginAsync = async (app) => {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post(
    '/api/payments/webhook',
    {
      // The provider sends bursts from few IPs, and unsigned requests are rejected before any database work.
      config: LIMITS.none,
      schema: {
        tags: ['payments'],
        summary: 'Payment provider webhook (HMAC signed)',
        description:
          'Body: {"id","type":"payment.succeeded","data":{"order_id","amount"}}. ' +
          'Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
          'Forged or stale (>5 min) signatures return 401 INVALID_SIGNATURE. ' +
          'A replayed event id is not processed again (409 DUPLICATE_EVENT).',
      },
    },
    async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers['x-signature'];
      verifySignature(
        Array.isArray(header) ? header[0] : header,
        raw,
        config.WEBHOOK_SECRET,
        config.WEBHOOK_TOLERANCE_SEC,
      );

      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new AppError(400, 'INVALID_JSON', 'Body is not valid JSON');
      }
      const parsed = eventSchema.safeParse(json);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', parsed.error.issues);
      }

      const outcome = await processEvent(parsed.data);
      if (outcome.duplicate) {
        req.log.warn({ eventId: parsed.data.id }, 'duplicate payment webhook ignored');
        const status = config.WEBHOOK_DUPLICATE_STATUS;
        return reply
          .code(status)
          .send(status >= 400
            ? errorBody('DUPLICATE_EVENT', 'This event was already processed')
            : { received: true, duplicate: true });
      }

      publishOrderEvent(outcome.order.id, 'payment', { payment_status: outcome.order.payment_status });
      if (outcome.transitioned) afterTransition(outcome.order);
      return reply.code(200).send({
        received: true,
        order_id: outcome.order.id,
        status: outcome.order.status,
        payment_status: outcome.order.payment_status,
      });
    },
  );
};
