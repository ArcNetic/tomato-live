import Fastify, { type FastifyError, type FastifyReply } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { redis } from './redis.js';
import { AppError, errorBody } from './errors.js';
import { authPlugin } from './auth/auth.js';
import { LIMITS, rateLimitPlugin } from './lib/rateLimit.js';
import { authRoutes } from './auth/routes.js';
import { orderRoutes } from './orders/routes.js';
import { paymentRoutes } from './payments/routes.js';
import { evalRoutes } from './eval/routes.js';
import { riderRoutes } from './riders/routes.js';
import { trackingRoutes } from './tracking/routes.js';
import { supportRoutes } from './support/routes.js';

/** Maps Fastify's own error codes to our codes. */
const FASTIFY_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

const PG_BAD_VALUE = new Set(['22P02', '22003', '22021', '22P05']);

export async function buildApp() {
  const app = Fastify({
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            level: 'info',
            serializers: {
              // Tracking may carry the JWT in the URL: keep it out of the logs.
              req: (req) => ({ method: req.method, url: req.url?.replace(/([?&]token=)[^&]+/, '$1***') }),
            },
          },
    trustProxy: true,
    bodyLimit: 256 * 1024,
    // Errors before routing, such as a malformed URL.
    frameworkErrors: (err, _req, reply) => {
      (reply as FastifyReply).code(400).send(errorBody('BAD_REQUEST', err.message));
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Endpoints without a body (e.g. accept) are often called with a JSON content
  // type and nothing in it. Treat that as an empty object, not as an error.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body.length === 0) return done(null, {});
    parseJson(req, body as string, done);
  });

  // ---- One error format for everything ------------------------------------
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send(
        errorBody('VALIDATION_ERROR', 'Request is invalid', {
          location: err.validationContext,
          issues: err.validation.map((v) => ({ path: v.instancePath || '/', message: v.message })),
        }),
      );
    }
    // Postgres "data exceptions" are bad client values: malformed uuid, number too large, NUL character.
    if (PG_BAD_VALUE.has((err as { code?: string }).code ?? '')) {
      return reply.code(400).send(errorBody('VALIDATION_ERROR', 'Malformed identifier or value'));
    }
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) {
      req.log.error({ err }, 'unhandled error');
      return reply.code(500).send(errorBody('INTERNAL', 'Something went wrong'));
    }
    return reply.code(status).send(errorBody(FASTIFY_CODES[status] ?? 'BAD_REQUEST', err.message));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url.split('?')[0]} not found`));
  });

  // ---- OpenAPI docs at /docs ----------------------------------------------
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Order dispatch and live tracking backend. All errors use the shape ' +
          '{"error":{"code","message","details?"}}. Authenticate with "Authorization: Bearer <jwt>".',
        version: '1.0.0',
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // ---- Modules -------------------------------------------------------------
  await app.register(authPlugin);
  await app.register(rateLimitPlugin);

  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live API', docs: '/docs', health: '/health' }));

  // Cheap liveness check for uptime pingers. ?deep=1 also checks Postgres and
  // Redis. That's kept optional so pingers don't keep the free DB awake.
  app.get('/health', { config: LIMITS.none, schema: { tags: ['meta'], summary: 'Health check (?deep=1 checks DB and Redis)' } }, async (req, reply) => {
    const deep = (req.query as Record<string, string>)?.deep;
    if (!deep) return { status: 'ok' };
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      return { status: 'ok', db: 'ok', redis: 'ok' };
    } catch (err) {
      return reply.code(503).send(errorBody('UNAVAILABLE', (err as Error).message));
    }
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(paymentRoutes);
  if (config.EVAL_MODE) await app.register(evalRoutes);

  return app;
}
