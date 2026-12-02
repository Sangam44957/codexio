import { describe, expect, it } from 'vitest';

import { loadMigrations } from '../src/migrate.js';

describe('loadMigrations', () => {
  it('finds the phase 1 migrations in order and pairs up/down files', async () => {
    const migrations = await loadMigrations();

    expect(migrations.map((m) => m.id)).toEqual(['0001', '0002', '0003']);
    expect(migrations.map((m) => m.name)).toEqual(['extensions_schema', 'users', 'refresh_tokens']);
  });
});
