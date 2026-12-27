import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pool, withTx } from '../db/pool.js';
import { AppError, unauthorized } from '../errors.js';
import { pointSchema } from '../lib/geo.js';
import { LIMITS } from '../lib/rateLimit.js';
import { authenticate } from './auth.js';

const registerBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.email().max(200).transform((e) => e.toLowerCase()),
    password: z.string().min(8).max(100),
    // Admins can't self-register; they're seeded from ADMIN_EMAIL/ADMIN_PASSWORD.
    role: z.enum(['customer', 'restaurant', 'rider']),
    location: pointSchema.optional().describe('Restaurant address / customer default drop-off'),
    capacity: z.number().int().min(1).max(10).optional().describe('Riders only, default 2'),
  })
  .refine((b) => b.role !== 'restaurant' || b.location, {
    message: 'Restaurants must provide a location',
    path: ['location'],
  });

const loginBody = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(100),
});

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/auth/register',
    { config: LIMITS.register, schema: { tags: ['auth'], summary: 'Create a customer, restaurant or rider account', body: registerBody } },
    async (req, reply) => {
      const b = req.body;
      const hash = await bcrypt.hash(b.password, 10);
      const user = await withTx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO users (role, name, email, password_hash, lat, lng)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (email) DO NOTHING
           RETURNING id, role, name, email`,
          [b.role, b.name, b.email, hash, b.location?.lat ?? null, b.location?.lng ?? null],
        );
        if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
        if (b.role === 'rider') {
          await c.query('INSERT INTO riders (user_id, capacity) VALUES ($1, $2)', [rows[0].id, b.capacity ?? 2]);
        }
        return rows[0];
      });
      const token = app.jwt.sign({ sub: user.id, role: user.role });
      return reply.code(201).send({ user, token });
    },
  );

  app.post(
    '/api/auth/login',
    { config: LIMITS.login, schema: { tags: ['auth'], summary: 'Log in and get a JWT', body: loginBody } },
    async (req) => {
      const { rows } = await pool.query(
        'SELECT id, role, name, email, password_hash FROM users WHERE email = $1',
        [req.body.email],
      );
      const u = rows[0];
      // Same error for unknown email and wrong password: don't reveal which.
      if (!u?.password_hash || !(await bcrypt.compare(req.body.password, u.password_hash))) {
        throw unauthorized('Invalid email or password');
      }
      return { user: { id: u.id, role: u.role, name: u.name, email: u.email }, token: app.jwt.sign({ sub: u.id, role: u.role }) };
    },
  );

  app.get(
    '/api/auth/me',
    { onRequest: authenticate, schema: { tags: ['auth'], summary: 'Who am I', security: [{ bearerAuth: [] }] } },
    async (req) => {
      const { rows } = await pool.query('SELECT id, role, name, email, lat, lng FROM users WHERE id = $1', [req.user.sub]);
      if (!rows[0]) throw unauthorized('User no longer exists');
      return { user: rows[0] };
    },
  );
};

/** Create the admin account from env vars if it doesn't exist yet. */
export async function seedAdmin(email?: string, password?: string) {
  if (!email || !password) return;
  const hash = await bcrypt.hash(password, 10);
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [email.toLowerCase(), hash],
  );
}

/** Public test logins, documented in the README. There is deliberately no admin among them. */
export const DEMO_PASSWORD = 'tomato-demo-2026';
export const DEMO_ACCOUNTS = [
  { role: 'customer', name: 'Demo Customer', email: 'customer@tomato.demo', lat: 19.0896, lng: 72.8656 },
  { role: 'restaurant', name: 'Demo Restaurant', email: 'restaurant@tomato.demo', lat: 19.076, lng: 72.8777 },
  { role: 'rider', name: 'Demo Rider', email: 'rider@tomato.demo', lat: null, lng: null },
] as const;

/** Create the demo accounts that don't exist yet (EVAL_MODE only). */
export async function seedDemoAccounts() {
  const emails = DEMO_ACCOUNTS.map((a) => a.email);
  const { rowCount } = await pool.query('SELECT 1 FROM users WHERE email = ANY($1)', [emails]);
  if (rowCount === emails.length) return;
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  await withTx(async (c) => {
    for (const a of DEMO_ACCOUNTS) {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [a.role, a.name, a.email, hash, a.lat, a.lng],
      );
      if (rows[0] && a.role === 'rider') await c.query('INSERT INTO riders (user_id) VALUES ($1)', [rows[0].id]);
    }
  });
}
