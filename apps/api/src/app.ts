import type { Server } from 'node:http';

import { loadEnv, type Env } from '@codexio/config';
import { createLogger, type Logger } from '@codexio/logger';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

import { createDbCheck, createDbPool, type DbCheck } from './db.js';
import { createAccessTokenService, type AccessTokenService } from './infrastructure/jwt.js';
import { registerAuthRoutes } from './transport/http/auth.js';

export interface AppOptions {
  readonly env?: Env;
  readonly logger?: Logger;
  readonly dbCheck?: DbCheck;
  readonly pool?: Pool;
  readonly tokens?: AccessTokenService;
}

/**
 * Build the HTTP app without binding a port. Dependencies are injected so
 * tests never read `process.env` and can capture log lines.
 */
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const env = options.env ?? loadEnv(process.env);
  const logger = options.logger ?? createLogger({ level: env.CODEXIO_LOG_LEVEL });
  const app: FastifyInstance = Fastify<Server>({
    loggerInstance: logger,
    requestIdHeader: 'request-id',
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
  });

  let check = options.dbCheck;
  let pool = options.pool;
  if (pool === undefined) {
    const p = createDbPool(env, (error) => {
      logger.warn({ error: error.message }, 'db.pool_error');
    });
    app.addHook('onClose', () => p.end());
    check ??= createDbCheck(p);
    pool = p;
  }
  const ready = check ?? createDbCheck(pool);
  const tokens = options.tokens ?? createAccessTokenService();
  void app.register(async (auth) => {
    await auth.register(rateLimit, {
      global: false,
      max: env.CODEXIO_AUTH_RATE_LIMIT_IP_PER_MINUTE,
      timeWindow: '1 minute',
    });
    registerAuthRoutes(auth, pool, tokens, env);
  });

  app.get('/', () => ({ hello: 'codexio' }));
  app.get('/healthz', () => ({ status: 'ok' }));
  app.get('/readyz', async (request, reply) => {
    if (await ready()) {
      return { status: 'ok' };
    }

    reply.code(503).type('application/problem+json');
    return {
      type: '/problems/database-unavailable',
      title: 'Database unavailable',
      status: 503,
      code: 'database_unavailable',
      detail: 'The API cannot reach its database.',
      instance: '/readyz',
      request_id: request.id,
    };
  });

  return app;
}
