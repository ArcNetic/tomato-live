import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { withTx } from '../db/pool.js';
import { pointSchema, randomPointNear, type Point } from '../lib/geo.js';
import { keys, redis } from '../redis.js';

const body = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(1000).default(0),
  customers: z.number().int().min(0).max(5000).default(0),
  near: pointSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

const SPREAD_KM = 2; // actors are scattered within this radius of `near`

/**
 * Test hook for automated grading. Registered ONLY when EVAL_MODE=true.
 * Creates actors in bulk and returns their ids and ready-to-use JWTs.
 * Riders get an initial position and a fresh last_seen, so they can be
 * dispatched immediately. They go offline 60 s later unless they ping.
 */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create test actors (EVAL_MODE only)',
        description:
          'Returns {"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}',
        body,
      },
    },
    async (req) => {
      const b = req.body;
      const make = (role: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({ role, name: `eval-${role}-${i + 1}`, ...randomPointNear(b.near, SPREAD_KM) }));
      const people = [...make('rider', b.riders), ...make('restaurant', b.restaurants), ...make('customer', b.customers)];

      const created = await withTx(async (c) => {
        // One bulk INSERT with unnest() instead of hundreds of round trips.
        // RETURNING keeps input order because rows are inserted in array order;
        // `ord` makes that explicit.
        const { rows } = await c.query<{ id: string; role: string; lat: number; lng: number }>(
          `INSERT INTO users (role, name, lat, lng)
           SELECT role, name, lat, lng
           FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[]) WITH ORDINALITY AS t(role, name, lat, lng, ord)
           ORDER BY ord
           RETURNING id, role, lat, lng`,
          [people.map((p) => p.role), people.map((p) => p.name), people.map((p) => p.lat), people.map((p) => p.lng)],
        );
        const riderIds = rows.filter((r) => r.role === 'rider').map((r) => r.id);
        if (riderIds.length) {
          await c.query(
            'INSERT INTO riders (user_id, capacity) SELECT unnest($1::uuid[]), $2',
            [riderIds, b.rider_capacity],
          );
        }
        return rows;
      });

      const riders = created.filter((r) => r.role === 'rider');
      if (riders.length) await seedRiderPositions(riders);

      const withToken = (r: { id: string; role: string }) => ({
        id: r.id,
        token: app.jwt.sign({ sub: r.id, role: r.role as 'rider' }, { expiresIn: '2d' }),
      });
      return {
        riders: riders.map((r) => ({ ...withToken(r), capacity: b.rider_capacity })),
        restaurants: created.filter((r) => r.role === 'restaurant').map(withToken),
        customers: created.filter((r) => r.role === 'customer').map(withToken),
      };
    },
  );
};

async function seedRiderPositions(riders: (Point & { id: string })[]) {
  const now = Date.now();
  const pipe = redis.pipeline();
  pipe.geoadd(keys.riderGeo, ...riders.flatMap((r) => [r.lng, r.lat, r.id]));
  pipe.zadd(keys.riderLastSeen, ...riders.flatMap((r) => [now, r.id]));
  // exec() resolves even when commands fail; each result is [error, value].
  const results = (await pipe.exec()) ?? [];
  const failed = results.find(([err]) => err);
  if (failed) throw failed[0];
}
