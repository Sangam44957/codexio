import argon2 from 'argon2';
import type { FastifyInstance } from 'fastify';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { $ZodIssue } from 'zod/v4/core';

import type { Pool } from 'pg';

const registerBody = z
  .object({
    email: z.string().trim().toLowerCase().min(3).max(254).pipe(z.email()),
    password: z.string().min(12).max(128),
    display_name: z.string().min(1).max(80).trim(),
    role: z.enum(['interviewer', 'candidate']),
  })
  .strict();

export function registerAuthRoutes(app: FastifyInstance, pool: Pool): void {
  app.post('/v1/auth/register', async (request, reply) => {
    const parsed = registerBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).type('application/problem+json');
      return {
        type: '/problems/validation-failed',
        title: 'Validation failed',
        status: 400,
        code: 'validation_failed',
        detail: 'Request body failed validation.',
        instance: '/v1/auth/register',
        request_id: request.id,
        errors: parsed.error.issues.map((i: $ZodIssue) => ({
          path: i.path.join('.'),
          code: i.code,
          message: i.message,
        })),
      };
    }

    const { email, password, display_name, role } = parsed.data;

    const password_hash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });

    const id = uuidv7();

    try {
      const { rows } = await pool.query<{
        id: string;
        email: string;
        display_name: string;
        role: string;
        created_at: string;
        disabled_at: string | null;
      }>(
        `INSERT INTO api.users (id, email, password_hash, display_name, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, email, display_name, role, created_at, disabled_at`,
        [id, email, password_hash, display_name, role],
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
        reply.code(409).type('application/problem+json');
        return {
          type: '/problems/email-taken',
          title: 'Email already registered',
          status: 409,
          code: 'email_taken',
          detail: 'An account with this email already exists.',
          instance: '/v1/auth/register',
          request_id: request.id,
        };
      }
      throw err;
    }
  });
}
