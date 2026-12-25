import fp from 'fastify-plugin';
import rateLimit from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.js';
import { config } from '../config.js';
import { AppError } from '../errors.js';

/** Stricter limits for expensive or guessable endpoints, set in a route's `config`. */
export const LIMITS = {
  login: { rateLimit: { max: 20, timeWindow: '1 minute' } }, // password guessing
  register: { rateLimit: { max: 60, timeWindow: '1 minute' } }, // bcrypt is slow on purpose
  support: { rateLimit: { max: 20, timeWindow: '1 minute' } }, // every question costs LLM calls
  none: { rateLimit: false as const },
};

/** On Render, Cloudflare sets this header itself, so clients can't fake it as they can X-Forwarded-For. */
function clientIp(req: FastifyRequest): string {
  const ip = req.headers['cf-connecting-ip'];
  return typeof ip === 'string' ? ip : req.ip;
}

/**
 * Limits are per user, not per IP: many riders may share one network.
 * The token is VERIFIED here, otherwise anyone could dodge the limit by
 * inventing user ids. Without a valid token the limit is per IP.
 * Counters are kept in memory. That suits one instance and spends none of the
 * Redis quota; with several instances, pass `redis` to the plugin instead.
 */
export const rateLimitPlugin = fp(async (app) => {
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_PER_MIN,
    timeWindow: '1 minute',
    cache: 20_000,
    keyGenerator: (req) => {
      const header = req.headers.authorization;
      const query = (req.query as Record<string, unknown> | undefined)?.token;
      const token = header?.startsWith('Bearer ') ? header.slice(7) : query;
      if (typeof token === 'string') {
        try {
          return `user:${app.jwt.verify<AuthUser>(token).sub}`;
        } catch {
          // invalid token: fall through to the IP
        }
      }
      return `ip:${clientIp(req)}`;
    },
    errorResponseBuilder: (_req, ctx) =>
      new AppError(429, 'RATE_LIMITED', `Too many requests, try again in ${Math.ceil(ctx.ttl / 1000)} seconds`, {
        limit: ctx.max,
        retry_after_seconds: Math.ceil(ctx.ttl / 1000),
      }),
  });

  // The plugin adds its check after a route's own onRequest hooks, so requests
  // failing authentication would never be counted. Move the check to the front.
  app.addHook('onRoute', (route) => {
    const limited = (route.config as { rateLimit?: unknown } | undefined)?.rateLimit !== false;
    if (limited && Array.isArray(route.onRequest) && route.onRequest.length > 1) {
      route.onRequest = [route.onRequest.at(-1)!, ...route.onRequest.slice(0, -1)];
    }
  });
});
