import type { Env } from '@codexio/config';
import argon2 from 'argon2';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { $ZodIssue } from 'zod/v4/core';

import type { Pool } from 'pg';

import {
  ACCESS_TOKEN_TTL_SECONDS,
  isExpiredTokenError,
  type AccessTokenService,
  type UserRole,
} from '../../infrastructure/jwt.js';
import {
  endRefreshSession,
  rotateRefreshSession,
  startRefreshSession,
} from '../../infrastructure/refresh-sessions.js';

type RefreshConfig = Pick<
  Env,
  | 'CODEXIO_REFRESH_TOKEN_TTL_SECONDS'
  | 'CODEXIO_REFRESH_COOKIE_NAME'
  | 'CODEXIO_REFRESH_COOKIE_SECURE'
>;

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

// A valid hash for a throwaway password. Verifying it when the email is
// unknown keeps login timing close to the known-email path.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$ZiWQuWn6dEugy/eJuUeNLQ$Zimb/gwb7jyp07TXIHnF/1lvuIv+Lw9fgYGdJkk75UA';

const email = z.string().trim().toLowerCase().min(3).max(254).pipe(z.email());

const registerBody = z
  .object({
    email,
    password: z.string().min(12).max(128),
    display_name: z.string().min(1).max(80).trim(),
    role: z.enum(['interviewer', 'candidate']),
  })
  .strict();

const loginBody = z
  .object({
    email,
    password: z.string().min(1).max(128),
  })
  .strict();

interface PublicUserRow {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  created_at: Date;
  disabled_at: Date | null;
}

interface UserRow extends PublicUserRow {
  password_hash: string;
}

interface ProblemOptions {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail: string;
}

function problem(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ProblemOptions,
): Record<string, unknown> {
  reply.code(options.status).type('application/problem+json');
  return {
    type: options.type,
    title: options.title,
    status: options.status,
    code: options.code,
    detail: options.detail,
    instance: request.url,
    request_id: request.id,
  };
}

function validationProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  issues: readonly $ZodIssue[],
): Record<string, unknown> {
  const body = problem(request, reply, {
    type: '/problems/validation-failed',
    title: 'Validation failed',
    status: 400,
    code: 'validation_failed',
    detail: 'Request body failed validation.',
  });
  return {
    ...body,
    errors: issues.map((issue) => ({
      path: issue.path.join('.'),
      code: issue.code,
      message: issue.message,
    })),
  };
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  return /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header)?.[1];
}

function readRefreshCookie(header: string | undefined, name: string): string | undefined {
  const prefix = `${name}=`;
  const matches = header
    ?.split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  const value = matches?.length === 1 ? matches[0]?.slice(prefix.length) : undefined;
  return value !== undefined && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

function writeRefreshCookie(
  reply: FastifyReply,
  config: RefreshConfig,
  value: string,
  maxAge: number,
): void {
  const secure = config.CODEXIO_REFRESH_COOKIE_SECURE ? '; Secure' : '';
  reply.header(
    'set-cookie',
    `${config.CODEXIO_REFRESH_COOKIE_NAME}=${value}; Path=/v1/auth; Max-Age=${String(maxAge)}; HttpOnly; SameSite=Strict${secure}`,
  );
}

function accessResponse(accessToken: string) {
  return { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS };
}

function invalidCredentials(request: FastifyRequest, reply: FastifyReply) {
  return problem(request, reply, {
    type: '/problems/invalid-credentials',
    title: 'Invalid credentials',
    status: 401,
    code: 'invalid_credentials',
    detail: 'The email or password is incorrect.',
  });
}

async function guardRefresh(request: FastifyRequest, reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
  if (request.headers['x-codexio-csrf'] !== '1') {
    return reply.send(
      problem(request, reply, {
        type: '/problems/csrf-failed',
        title: 'CSRF check failed',
        status: 403,
        code: 'csrf_failed',
        detail: 'The X-Codexio-CSRF header must be set to 1.',
      }),
    );
  }
}

export function registerAuthRoutes(
  app: FastifyInstance,
  pool: Pool,
  tokens: AccessTokenService,
  config: RefreshConfig,
): void {
  // Each auth write route gets its own per-IP budget.
  const configWithRateLimit = { rateLimit: {} };
  app.setErrorHandler<Error & { statusCode?: number }>((error, request, reply) => {
    if (error.statusCode !== 429) throw error;
    reply.header('cache-control', 'no-store');
    return reply.send(
      problem(request, reply, {
        type: '/problems/rate-limited',
        title: 'Too many requests',
        status: 429,
        code: 'rate_limited',
        detail: 'Retry after the interval in the Retry-After header.',
      }),
    );
  });

  app.post('/v1/auth/register', { config: configWithRateLimit }, async (request, reply) => {
    const parsed = registerBody.safeParse(request.body);
    if (!parsed.success) {
      return validationProblem(request, reply, parsed.error.issues);
    }

    const { email: address, password, display_name, role } = parsed.data;
    const password_hash = await argon2.hash(password, ARGON2_OPTIONS);
    const id = uuidv7();

    try {
      const { rows } = await pool.query<PublicUserRow>(
        `INSERT INTO api.users (id, email, password_hash, display_name, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, email, display_name, role, created_at, disabled_at`,
        [id, address, password_hash, display_name, role],
      );

      reply.code(201);
      return rows[0];
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === '23505'
      ) {
        return problem(request, reply, {
          type: '/problems/email-taken',
          title: 'Email already registered',
          status: 409,
          code: 'email_taken',
          detail: 'An account with this email already exists.',
        });
      }
      throw err;
    }
  });

  app.post('/v1/auth/login', { config: configWithRateLimit }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success) {
      return validationProblem(request, reply, parsed.error.issues);
    }

    const { email: address, password } = parsed.data;
    const { rows } = await pool.query<UserRow>(
      `SELECT id, email, password_hash, display_name, role, created_at, disabled_at
       FROM api.users
       WHERE email = $1`,
      [address],
    );
    const user = rows[0];

    const passwordMatches = await argon2.verify(
      user?.password_hash ?? DUMMY_PASSWORD_HASH,
      password,
    );
    if (user === undefined || !passwordMatches) {
      return invalidCredentials(request, reply);
    }

    if (user.disabled_at !== null) {
      return problem(request, reply, {
        type: '/problems/account-disabled',
        title: 'Account disabled',
        status: 403,
        code: 'account_disabled',
        detail: 'This account has been disabled.',
      });
    }

    const accessToken = await tokens.signAccess({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    const ttl = config.CODEXIO_REFRESH_TOKEN_TTL_SECONDS;
    const refreshToken = await startRefreshSession(pool, user.id, user.password_hash, ttl);
    if (refreshToken === undefined) {
      return invalidCredentials(request, reply);
    }
    writeRefreshCookie(reply, config, refreshToken, ttl);
    return accessResponse(accessToken);
  });

  app.post(
    '/v1/auth/refresh',
    { config: configWithRateLimit, onRequest: guardRefresh },
    async (request, reply) => {
      const token = readRefreshCookie(request.headers.cookie, config.CODEXIO_REFRESH_COOKIE_NAME);
      const rotation =
        token === undefined ? undefined : await rotateRefreshSession(pool, token, tokens);
      if (rotation?.status === 'rotated') {
        writeRefreshCookie(reply, config, rotation.refreshToken, rotation.maxAge);
        return accessResponse(rotation.accessToken);
      }

      writeRefreshCookie(reply, config, '', 0);
      if (rotation?.status === 'reused') {
        request.log.warn('auth.refresh.reused');
        return problem(request, reply, {
          type: '/problems/refresh-reused',
          title: 'Refresh token reused',
          status: 401,
          code: 'refresh_reused',
          detail: 'The session has been revoked.',
        });
      }
      return problem(request, reply, {
        type: '/problems/refresh-invalid',
        title: 'Invalid refresh token',
        status: 401,
        code: 'refresh_invalid',
        detail: 'A valid refresh token is required.',
      });
    },
  );

  app.post(
    '/v1/auth/logout',
    { config: configWithRateLimit, onRequest: guardRefresh },
    async (request, reply) => {
      const token = readRefreshCookie(request.headers.cookie, config.CODEXIO_REFRESH_COOKIE_NAME);
      if (token !== undefined) {
        await endRefreshSession(pool, token);
      }
      writeRefreshCookie(reply, config, '', 0);
      return reply.code(204).send();
    },
  );

  app.get('/.well-known/jwks.json', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return tokens.jwks();
  });

  app.get('/v1/me', async (request, reply) => {
    const token = bearerToken(request.headers.authorization);
    if (token === undefined) {
      return problem(request, reply, {
        type: '/problems/unauthorized',
        title: 'Unauthorized',
        status: 401,
        code: 'unauthorized',
        detail: 'A valid Bearer access token is required.',
      });
    }

    let claims;
    try {
      claims = await tokens.verifyAccess(token);
    } catch (error: unknown) {
      if (isExpiredTokenError(error)) {
        return problem(request, reply, {
          type: '/problems/token-expired',
          title: 'Access token expired',
          status: 401,
          code: 'token_expired',
          detail: 'The access token has expired.',
        });
      }
      return problem(request, reply, {
        type: '/problems/token-invalid',
        title: 'Invalid access token',
        status: 401,
        code: 'token_invalid',
        detail: 'The access token could not be verified.',
      });
    }

    const { rows } = await pool.query<PublicUserRow>(
      `SELECT id, email, display_name, role, created_at, disabled_at
       FROM api.users
       WHERE id = $1`,
      [claims.sub],
    );
    const user = rows[0];

    if (user === undefined) {
      return problem(request, reply, {
        type: '/problems/token-invalid',
        title: 'Invalid access token',
        status: 401,
        code: 'token_invalid',
        detail: 'The access token subject no longer exists.',
      });
    }

    if (user.disabled_at !== null) {
      return problem(request, reply, {
        type: '/problems/account-disabled',
        title: 'Account disabled',
        status: 403,
        code: 'account_disabled',
        detail: 'This account has been disabled.',
      });
    }

    return user;
  });
}
