export default async function setup() {
  process.env.NODE_ENV = 'test';
  const { migrate } = await import('../src/db/migrate.js');
  const { pool } = await import('../src/db/pool.js');
  const { redis } = await import('../src/redis.js');
  await migrate();
  await pool.end();
  redis.disconnect();
}
