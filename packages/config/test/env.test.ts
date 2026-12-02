import { describe, expect, it } from 'vitest';

import { EnvValidationError, loadEnv } from '../src/index.js';

const validEnv = {
  CODEXIO_DATABASE_URL: 'postgres://codexio:codexio@localhost:5432/codexio',
} as const;

function errorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected the function to throw');
}

describe('loadEnv', () => {
  it('applies defaults and coerces the port', () => {
    const env = loadEnv({ ...validEnv, CODEXIO_PORT: '8080' });

    expect(env.CODEXIO_NODE_ENV).toBe('development');
    expect(env.CODEXIO_HOST).toBe('0.0.0.0');
    expect(env.CODEXIO_PORT).toBe(8080);
    expect(env.CODEXIO_LOG_LEVEL).toBe('info');
    expect(env.CODEXIO_DATABASE_URL).toBe(validEnv.CODEXIO_DATABASE_URL);
  });

  it('ignores variables without the CODEXIO_ prefix', () => {
    expect(() => loadEnv({ ...validEnv, PATH: '/usr/bin' })).not.toThrow();
  });

  it('defaults refresh cookies to secure and allows local HTTP only outside production', () => {
    const localHttp = { ...validEnv, CODEXIO_REFRESH_COOKIE_SECURE: 'false' };
    expect(loadEnv(validEnv).CODEXIO_REFRESH_COOKIE_SECURE).toBe(true);
    expect(loadEnv(localHttp).CODEXIO_REFRESH_COOKIE_SECURE).toBe(false);
    expect(() => loadEnv({ ...localHttp, CODEXIO_NODE_ENV: 'production' })).toThrow(
      /CODEXIO_REFRESH_COOKIE_SECURE.*must be true in production/,
    );
  });

  it('refuses to start and names DATABASE_URL when it is missing', () => {
    expect(() => loadEnv({})).toThrow(EnvValidationError);
    expect(() => loadEnv({})).toThrow(/CODEXIO_DATABASE_URL/);
    expect(() => loadEnv({})).toThrow(/is required but not set/);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => loadEnv({ CODEXIO_DATABASE_URL: 'https://example.com/db' })).toThrow(
      /CODEXIO_DATABASE_URL.*postgres/s,
    );
  });

  it('rejects an empty DATABASE_URL', () => {
    expect(() => loadEnv({ CODEXIO_DATABASE_URL: '' })).toThrow(/CODEXIO_DATABASE_URL/);
  });

  it('rejects unknown CODEXIO_ variables (typos)', () => {
    expect(() => loadEnv({ ...validEnv, CODEXIO_DATABSE_URL: 'postgres://typo/db' })).toThrow(
      /CODEXIO_DATABSE_URL.*not a recognized/s,
    );
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadEnv({ ...validEnv, CODEXIO_PORT: '70000' })).toThrow(/CODEXIO_PORT/);
  });

  it('never prints a secret value in the error message', () => {
    const message = errorMessage(() =>
      loadEnv({
        CODEXIO_DATABASE_URL: 'postgres://user:super-secret@localhost/db',
        CODEXIO_PORT: '70000',
      }),
    );

    expect(message).toContain('CODEXIO_PORT');
    expect(message).not.toContain('super-secret');
  });
});
