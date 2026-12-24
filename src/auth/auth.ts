import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { AppError, forbidden, unauthorized } from '../errors.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  sub: string; // user id
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

/** Registers JWT signing/verification on the app (app.jwt.sign / req.jwtVerify). */
export const authPlugin = fp(async (app) => {
  await app.register(fastifyJwt, {
    secret: config.JWT_SECRET,
    sign: { expiresIn: '7d' },
    // Browsers' EventSource can't send headers, so SSE tracking may pass
    // ?token=<jwt> instead of an Authorization header.
    verify: {
      extractToken: (req: FastifyRequest) => {
        const header = req.headers.authorization;
        if (header?.startsWith('Bearer ')) return header.slice(7);
        const q = req.query as Record<string, unknown> | undefined;
        return typeof q?.token === 'string' ? q.token : undefined;
      },
    },
  });
});

/** preHandler: require a valid JWT. Sets req.user. */
export async function authenticate(req: FastifyRequest, _reply: FastifyReply) {
  try {
    await req.jwtVerify();
  } catch {
    throw unauthorized('Missing or invalid token');
  }
  if (!req.user?.sub || !ROLES.includes(req.user.role)) throw unauthorized('Invalid token payload');
}

/** preHandler: require a valid JWT with one of the given roles. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await authenticate(req, reply);
    if (!roles.includes(req.user.role)) {
      throw forbidden(`This endpoint requires role: ${roles.join(' or ')}`);
    }
  };
}

/** Throws 403 unless the caller is the given user (or an admin). */
export function assertSelfOrAdmin(req: FastifyRequest, userId: string) {
  if (req.user.role !== 'admin' && req.user.sub !== userId) {
    throw new AppError(403, 'FORBIDDEN', 'You can only act on your own account');
  }
}
