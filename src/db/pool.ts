import pg from 'pg';
import { config } from '../config.js';

// Postgres returns NUMERIC as a string to avoid precision loss. Money here is
// numeric(10,2), which fits safely in a JS number, so parse it.
pg.types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
});

// The database may close a connection at any time (Neon restarts, network).
// The pool replaces it by itself, but without a listener Node treats the event
// as an uncaught exception and the whole server exits.
const onConnectionLost = (err: Error) => console.error(`[db] connection lost: ${err.message}`);
pool.on('error', onConnectionLost);

export type Db = pg.Pool | pg.PoolClient;

/** Run fn inside a transaction: COMMIT if it resolves, ROLLBACK if it throws. */
export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  client.on('error', onConnectionLost); // the pool only listens on idle connections
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.off('error', onConnectionLost);
    client.release();
  }
}
