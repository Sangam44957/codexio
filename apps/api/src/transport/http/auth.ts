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

export function registerAuthRoutes(
  app: FastifyInstance,
  pool: Pool,
  tokens: AccessTokenService,
): void {
  app.post('/v1/auth/register', async (request, reply) => {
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

  app.post('/v1/auth/login', async (request, reply) => {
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

    if (user === undefined) {
      await argon2.verify(DUMMY_PASSWORD_HASH, password);
      return problem(request, reply, {
        type: '/problems/invalid-credentials',
        title: 'Invalid credentials',
        status: 401,
        code: 'invalid_credentials',
        detail: 'The email or password is incorrect.',
      });
    }

    const passwordMatches = await argon2.verify(user.password_hash, password);
    if (!passwordMatches) {
      return problem(request, reply, {
        type: '/problems/invalid-credentials',
        title: 'Invalid credentials',
        status: 401,
        code: 'invalid_credentials',
        detail: 'The email or password is incorrect.',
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

    const access_token = await tokens.signAccess({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    return {
      access_token,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
    };
  });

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
