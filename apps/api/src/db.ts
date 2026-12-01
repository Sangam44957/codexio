import type { Env } from '@codexio/config';
import { Pool } from 'pg';

/** A readiness probe returns true only when the database answered a query. */
export type DbCheck = () => Promise<boolean>;

export const DB_TIMEOUT_MS = 1000;

/** One small pool; PgBouncer caps server connections later (step 2.7). */
export function createDbPool(env: Env, onError?: (error: Error) => void): Pool {
  const pool = new Pool({
    connectionString: env.CODEXIO_DATABASE_URL,
    connectionTimeoutMillis: DB_TIMEOUT_MS,
    idleTimeoutMillis: DB_TIMEOUT_MS,
    max: 2,
  });

  // An idle client killed by Postgres emits on the pool, not on the query.
  // Without a listener that error crashes the process.
  pool.on('error', (error: Error) => {
    onError?.(error);
  });

  return pool;
}

/** `SELECT 1` is enough for readiness; schema checks arrive with migrations. */
export function createDbCheck(pool: Pool): DbCheck {
  return () =>
    pool
      .query('SELECT 1')
      .then(() => true)
      .catch(() => false);
}
