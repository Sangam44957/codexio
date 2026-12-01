import type { Server } from 'node:http';

import { loadEnv, type Env } from '@codexio/config';
import { createLogger, type Logger } from '@codexio/logger';
import Fastify, { LogController, type FastifyInstance } from 'fastify';

export interface AppOptions {
  readonly env?: Env;
  readonly logger?: Logger;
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

  app.get('/', () => ({ hello: 'codexio' }));
  app.get('/healthz', () => ({ status: 'ok' }));

  return app;
}
