import { createHash, randomUUID } from 'node:crypto';

import { loadEnv } from '@codexio/config';
import { createLogger } from '@codexio/logger';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import { createAccessTokenService } from '../src/infrastructure/jwt.js';
import { createMigrationRunner, type MigrationRunner } from '../src/migrate.js';

const databaseUrl = process.env['TEST_DATABASE_URL'];

describe.skipIf(databaseUrl === undefined)('refresh sessions with PostgreSQL', () => {
  const credentials = {
    email: `refresh-${randomUUID()}@example.test`,
    password: 'long test password',
  };
  const tokens = createAccessTokenService();
  const csrfHeaders = { 'x-codexio-csrf': '1' };
  let runner: MigrationRunner;
  let app: FastifyInstance;

  beforeAll(async () => {
    if (databaseUrl === undefined) throw new Error('TEST_DATABASE_URL is required');
    const env = loadEnv({ CODEXIO_DATABASE_URL: databaseUrl, CODEXIO_NODE_ENV: 'test' });
    const logger = createLogger({ level: 'silent' });
    runner = await createMigrationRunner({ connectionString: databaseUrl, logger });
    await runner.up();
    app = buildApp({ env, logger, tokens });
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { ...credentials, display_name: 'Test User', role: 'candidate' },
    });
    expect(registered.statusCode).toBe(201);
  });

  afterAll(() => cleanup(app, runner));

  async function cleanup(server?: FastifyInstance, migrations?: MigrationRunner) {
    try {
      if (server && migrations) {
        await server.close();
        await migrations.pool.query('DELETE FROM api.users WHERE email = $1', [credentials.email]);
      }
    } finally {
      await migrations?.pool.end();
    }
  }

  function refreshCookie(header: string | string[] | undefined): string {
    const value = (Array.isArray(header) ? header[0] : header)?.split(';')[0];
    if (value === undefined) throw new Error('Expected a refresh cookie');
    return value;
  }

  async function login(): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: credentials,
    });
    expect(response.statusCode).toBe(200);
    return refreshCookie(response.headers['set-cookie']);
  }

  function refresh(cookie: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { ...csrfHeaders, cookie },
    });
  }

  function logout(cookie?: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: cookie === undefined ? csrfHeaders : { ...csrfHeaders, cookie },
    });
  }

  function digest(cookie: string): Buffer {
    return createHash('sha256').update(cookie.slice('codexio_refresh='.length)).digest();
  }

  it('rotates a hashed token and revokes its descendants on reuse while another login stays valid', async () => {
    const initial = await login();
    const otherLogin = await login();
    const stored = await runner.pool.query(
      'SELECT token_hash FROM api.refresh_tokens WHERE token_hash = $1',
      [digest(initial)],
    );
    expect(stored.rows).toHaveLength(1);

    const rotated = await refresh(initial);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.headers['cache-control']).toBe('no-store');
    const next = refreshCookie(rotated.headers['set-cookie']);
    expect(next).not.toBe(initial);
    const { access_token } = rotated.json<{ access_token: string }>();
    await expect(tokens.verifyAccess(access_token)).resolves.toMatchObject({
      email: credentials.email,
    });

    const replayed = await refresh(initial);
    expect(replayed.statusCode).toBe(401);
    expect(replayed.json()).toMatchObject({ code: 'refresh_reused' });
    expect(replayed.headers['set-cookie']).toContain('Max-Age=0');
    const rejected = await refresh(next);
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json()).toMatchObject({ code: 'refresh_invalid' });
    expect((await refresh(otherLogin)).statusCode).toBe(200);
  });

  it('serializes concurrent uses of the same token', async () => {
    const initial = await login();
    const [first, second] = await Promise.all([refresh(initial), refresh(initial)]);
    const [winner, loser] = first.statusCode === 200 ? [first, second] : [second, first];
    expect(winner.statusCode).toBe(200);
    expect(loser.statusCode).toBe(401);
    expect(loser.json()).toMatchObject({ code: 'refresh_reused' });
    expect((await refresh(refreshCookie(winner.headers['set-cookie']))).statusCode).toBe(401);
  });

  it('keeps a family revoked when a replay races a rotation of its current token', async () => {
    const initial = await login();
    const rotated = await refresh(initial);
    const current = refreshCookie(rotated.headers['set-cookie']);
    const [replayed, concurrent] = await Promise.all([refresh(initial), refresh(current)]);
    expect(replayed.statusCode).toBe(401);
    expect(replayed.json()).toMatchObject({ code: 'refresh_reused' });
    expect([200, 401]).toContain(concurrent.statusCode);
    const latest =
      concurrent.statusCode === 200 ? refreshCookie(concurrent.headers['set-cookie']) : current;
    expect((await refresh(latest)).statusCode).toBe(401);
  });

  it('requires the CSRF header and makes logout idempotent', async () => {
    const cookie = await login();
    for (const url of ['/v1/auth/refresh', '/v1/auth/logout']) {
      const response = await app.inject({ method: 'POST', url, headers: { cookie } });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'csrf_failed' });
    }

    const rotated = await refresh(cookie);
    expect(rotated.statusCode).toBe(200);
    const current = refreshCookie(rotated.headers['set-cookie']);
    const loggedOut = await logout(cookie);
    expect(loggedOut.statusCode).toBe(204);
    expect(loggedOut.headers['set-cookie']).toContain('Max-Age=0');
    expect((await logout(cookie)).statusCode).toBe(204);
    expect((await logout()).statusCode).toBe(204);
    expect((await refresh(current)).statusCode).toBe(401);
  });

  it('rejects an expired family and never extends its expiry on rotation', async () => {
    const initial = await login();
    const family = `SELECT family_id FROM api.refresh_tokens WHERE token_hash = $1`;
    await runner.pool.query(
      `UPDATE api.refresh_token_families SET expires_at = now() + interval '1 minute' WHERE id = (${family})`,
      [digest(initial)],
    );
    const rotated = await refresh(initial);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.headers['set-cookie']).toMatch(/Max-Age=(?:[1-5]?\d|60);/);

    await runner.pool.query(
      `UPDATE api.refresh_token_families SET expires_at = now() WHERE id = (${family})`,
      [digest(initial)],
    );
    const expired = await refresh(initial);
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ code: 'refresh_invalid' });
  });

  it('preserves the current refresh token if signing the replacement fails', async () => {
    const initial = await login();
    const signer = vi
      .spyOn(tokens, 'signAccess')
      .mockRejectedValueOnce(new Error('signing failed'));
    try {
      expect((await refresh(initial)).statusCode).toBe(500);
      expect((await refresh(initial)).statusCode).toBe(200);
    } finally {
      signer.mockRestore();
    }
  });
});
