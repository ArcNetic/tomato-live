import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';
import { redis } from './redis.js';
import { seedAdmin, seedDemoAccounts } from './auth/routes.js';
import { createDispatcher } from './dispatch/worker.js';

async function main() {
  const applied = await migrate();
  if (applied.length) console.log(`migrations applied: ${applied.join(', ')}`);
  await seedAdmin(config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
  if (config.EVAL_MODE) await seedDemoAccounts();

  const app = await buildApp();
  await app.listen({ port: config.PORT, host: '0.0.0.0' });

  const dispatcher = createDispatcher((err) => app.log.error({ err }, 'dispatch cycle failed'));
  dispatcher.start();

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    await dispatcher.stop();
    await pool.end();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
