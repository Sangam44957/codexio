import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnv } from '@codexio/config';
import { createLogger } from '@codexio/logger';
import { Pool, type PoolClient } from 'pg';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

export type MigrationDirection = 'up' | 'down';

export interface Migration {
  readonly id: string;
  readonly name: string;
}

export interface MigrationRunner {
  readonly pool: Pool;
  up(): Promise<void>;
  down(): Promise<void>;
  applied(): Promise<readonly string[]>;
}

function upFile(migration: Migration): string {
  return `${migration.id}_${migration.name}.up.sql`;
}

function downFile(migration: Migration): string {
  return `${migration.id}_${migration.name}.down.sql`;
}

function parseMigration(file: string): Migration | undefined {
  const match = /^(\d{4})_(.+)\.(up|down)\.sql$/.exec(file);
  if (match === null) {
    return undefined;
  }
  return { id: match[1] ?? '', name: match[2] ?? '' };
}

export async function loadMigrations(dir: URL = MIGRATIONS_DIR): Promise<readonly Migration[]> {
  const files = await readdir(dir);
  const byId = new Map<string, Migration>();
  for (const file of files) {
    const migration = parseMigration(file);
    if (migration !== undefined) {
      byId.set(migration.id, migration);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Returns applied migration ids after creating the tracking table if needed. */
export async function appliedMigrations(client: PoolClient): Promise<readonly string[]> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS api;`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.codexio_schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const result = await client.query<{ id: string }>(
    'SELECT id FROM public.codexio_schema_migrations ORDER BY id',
  );
  return result.rows.map((row) => row.id);
}

export async function createMigrationRunner(options: {
  readonly connectionString: string;
  readonly logger?: ReturnType<typeof createLogger>;
  readonly migrations?: readonly Migration[];
}): Promise<MigrationRunner> {
  const pool = new Pool({ connectionString: options.connectionString, max: 1 });
  const logger = options.logger ?? createLogger({ service: 'api-migrator' });
  const migrations = options.migrations ?? (await loadMigrations());

  async function applied(): Promise<readonly string[]> {
    const client = await pool.connect();
    try {
      return await appliedMigrations(client);
    } finally {
      client.release();
    }
  }

  async function up(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const done = await appliedMigrations(client);
      for (const migration of migrations) {
        if (done.includes(migration.id)) {
          continue;
        }
        const sql = await readFile(join(MIGRATIONS_DIR.pathname, upFile(migration)), 'utf8');
        logger.info({ migration: migration.id }, 'migration.up');
        await client.query(sql);
        await client.query('INSERT INTO public.codexio_schema_migrations (id) VALUES ($1)', [
          migration.id,
        ]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function down(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const done = await appliedMigrations(client);
      for (const migration of [...migrations].reverse()) {
        if (!done.includes(migration.id)) {
          continue;
        }
        const sql = await readFile(join(MIGRATIONS_DIR.pathname, downFile(migration)), 'utf8');
        logger.info({ migration: migration.id }, 'migration.down');
        // Remove the tracking row first so a failed down rolls back cleanly.
        await client.query('DELETE FROM public.codexio_schema_migrations WHERE id = $1', [
          migration.id,
        ]);
        await client.query(sql);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return { pool, up, down, applied };
}

export async function runMigrations(
  direction: MigrationDirection,
  connectionString: string,
): Promise<void> {
  const runner = await createMigrationRunner({ connectionString });
  try {
    if (direction === 'up') {
      await runner.up();
    } else {
      await runner.down();
    }
  } finally {
    await runner.pool.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const direction = process.argv[2] ?? 'up';
  if (direction !== 'up' && direction !== 'down') {
    throw new Error(`Unknown migration direction: ${direction}`);
  }
  const env = loadEnv(process.env);
  await runMigrations(direction, env.CODEXIO_DATABASE_URL);
}
