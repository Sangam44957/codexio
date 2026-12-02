import { loadEnv } from '@codexio/config';
import { createLogger } from '@codexio/logger';
import { importJWK, jwtVerify } from 'jose';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  createAccessTokenService,
  type AccessTokenService,
  type PublicJwk,
} from '../src/infrastructure/jwt.js';

const env = loadEnv({
  CODEXIO_DATABASE_URL: 'postgres://codexio:codexio@localhost:5432/codexio',
});
const dbReady = () => Promise.resolve(true);
const passwordHash =
  '$argon2id$v=19$m=19456,t=2,p=1$AXDGR7NfLAv24LpEzFROlg$CY3PgZSpAb+A25YC+HJqthBkJ9VIDAIlKJ7KySble7M';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  role: 'interviewer' | 'candidate' | 'admin';
  created_at: Date;
  disabled_at: Date | null;
}

function fakePool(): {
  pool: Pool;
  query: ReturnType<
    typeof vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>
  >;
} {
  const query = vi.fn((_sql: string, _values?: unknown[]): Promise<{ rows: unknown[] }> =>
    Promise.resolve({ rows: [] }),
  );
  return { pool: { query } as unknown as Pool, query };
}

function testApp(pool: Pool, tokens: AccessTokenService) {
  return buildApp({
    env,
    logger: createLogger({ destination: { write() {} } }),
    dbCheck: dbReady,
    pool,
    tokens,
  });
}

const user: UserRow = {
  id: '01935f6a-0000-7000-8000-000000000001',
  email: 'ada@example.com',
  password_hash: passwordHash,
  display_name: 'Ada Lovelace',
  role: 'candidate',
  created_at: new Date('2026-12-01T10:00:00.000Z'),
  disabled_at: null,
};

const claims = {
  sub: user.id,
  email: user.email,
  role: user.role,
} as const;

describe('access tokens', () => {
  it('signs tokens that verify against the published JWKS', async () => {
    const tokens = createAccessTokenService();
    const token = await tokens.signAccess(claims);
    const [jwk] = tokens.jwks().keys;

    expect(jwk).toMatchObject({
      kty: 'OKP',
      crv: 'Ed25519',
      use: 'sig',
      alg: 'EdDSA',
    });
    expect(jwk).not.toHaveProperty('d');

    if (jwk === undefined) {
      throw new Error('JWKS did not contain a key');
    }

    const publicKey = await importJWK(jwk, 'EdDSA');
    const { payload } = await jwtVerify(token, publicKey, {
      algorithms: ['EdDSA'],
      issuer: 'codexio',
      audience: 'codexio-access',
    });

    expect(payload).toMatchObject(claims);
  });

  it('rejects an expired token', async () => {
    const tokens = createAccessTokenService();
    const issuedAt = new Date(Date.now() - (ACCESS_TOKEN_TTL_SECONDS + 60) * 1000);
    const token = await tokens.signAccess(claims, issuedAt);

    await expect(tokens.verifyAccess(token)).rejects.toMatchObject({
      code: 'ERR_JWT_EXPIRED',
    });
  });
});

describe('auth routes', () => {
  it('limits auth writes per client and route before database work', async () => {
    const { pool, query } = fakePool();
    const app = buildApp({
      env: { ...env, CODEXIO_AUTH_RATE_LIMIT_IP_PER_MINUTE: 1 },
      logger: createLogger({ level: 'silent' }),
      pool,
    });
    try {
      for (const path of ['register', 'login', 'refresh', 'logout']) {
        const request = {
          method: 'POST' as const,
          url: '/v1/auth/' + path,
          headers: { 'x-codexio-csrf': '1' },
        };
        const first = await app.inject(request);
        expect(first.statusCode).not.toBe(429);
        const limited = await app.inject({
          ...request,
          headers: {
            ...request.headers,
            'x-forwarded-for': '192.0.2.2',
            cookie: 'codexio_refresh=' + 'a'.repeat(43),
          },
        });
        expect(limited.statusCode).toBe(429);
        expect(limited.json()).toMatchObject({ code: 'rate_limited', status: 429 });
        expect(limited.headers['content-type']).toContain('application/problem+json');
        expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
        const other = await app.inject({ ...request, remoteAddress: '192.0.2.3' });
        expect(other.statusCode).toBe(first.statusCode);
      }
      expect(query).not.toHaveBeenCalled();
      expect((await app.inject('/healthz')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('logs in and returns an access token that verifies through JWKS', async () => {
    const { pool, query } = fakePool();
    query
      .mockResolvedValueOnce({ rows: [user] })
      .mockResolvedValueOnce({ rows: [{ family_id: 'id' }] });
    const tokens = createAccessTokenService();
    const app = testApp(pool, tokens);

    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'ADA@example.com', password: 'correct horse battery staple' },
    });

    expect(login.statusCode).toBe(200);
    expect(login.headers['cache-control']).toBe('no-store');
    expect(login.headers['set-cookie']).toMatch(
      /^codexio_refresh=[\w-]{43}; .*HttpOnly; SameSite=Strict; Secure$/,
    );
    const body = login.json<{
      access_token: string;
      token_type: string;
      expires_in: number;
    }>();
    expect(body).toMatchObject({ token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE email = $1'), [
      'ada@example.com',
    ]);

    const jwks = await app.inject({ method: 'GET', url: '/.well-known/jwks.json' });
    expect(jwks.statusCode).toBe(200);
    expect(jwks.headers['cache-control']).toBe('public, max-age=300');
    const key = jwks.json<{ keys: PublicJwk[] }>().keys[0];
    if (key === undefined) {
      throw new Error('JWKS did not contain a key');
    }

    const publicKey = await importJWK(key, 'EdDSA');
    const { payload } = await jwtVerify(body.access_token, publicKey, {
      algorithms: ['EdDSA'],
      issuer: 'codexio',
      audience: 'codexio-access',
    });
    expect(payload).toMatchObject(claims);

    query.mockResolvedValueOnce({ rows: [user] });
    const me = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      role: user.role,
      disabled_at: null,
    });

    await app.close();
  });

  it('returns 401 invalid_credentials for a wrong password', async () => {
    const { pool, query } = fakePool();
    query.mockResolvedValueOnce({ rows: [user] });
    const app = testApp(pool, createAccessTokenService());

    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: user.email, password: 'not the right password' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({
      code: 'invalid_credentials',
      instance: '/v1/auth/login',
    });
    await app.close();
  });

  it('returns 401 token_expired for an expired access token', async () => {
    const { pool, query } = fakePool();
    const tokens = createAccessTokenService();
    const expired = await tokens.signAccess(
      claims,
      new Date(Date.now() - (ACCESS_TOKEN_TTL_SECONDS + 60) * 1000),
    );
    const app = testApp(pool, tokens);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${expired}` },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'token_expired', instance: '/v1/me' });
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns 401 unauthorized when the Authorization header is missing', async () => {
    const { pool } = fakePool();
    const app = testApp(pool, createAccessTokenService());

    const response = await app.inject({ method: 'GET', url: '/v1/me' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'unauthorized', instance: '/v1/me' });
    await app.close();
  });
});
