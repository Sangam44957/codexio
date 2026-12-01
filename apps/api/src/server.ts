import { pathToFileURL } from 'node:url';

import { loadEnv } from '@codexio/config';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';

export interface ServerHandle {
  readonly app: FastifyInstance;
  readonly close: () => Promise<void>;
}

/** The only signal features the shutdown wiring needs. */
export interface SignalEmitter {
  once(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
}

/**
 * Register SIGTERM/SIGINT handlers that stop accepting connections and wait
 * for in-flight requests before resolving `close` (§13.1). The first signal
 * wins; repeated calls share one shutdown promise.
 */
export function installGracefulShutdown(
  app: FastifyInstance,
  emitter: SignalEmitter = process,
): () => Promise<void> {
  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closing ??= app.close();
    return closing;
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    emitter.once(signal, () => {
      app.log.info({ signal }, 'shutdown.started');
      void close()
        .then(() => {
          app.log.info('shutdown.complete');
        })
        .catch((error: unknown) => {
          app.log.error({ error }, 'shutdown.failed');
        });
    });
  }

  return close;
}

export async function startServer(): Promise<ServerHandle> {
  const env = loadEnv(process.env);
  const app = buildApp({ env });

  await app.listen({ host: env.CODEXIO_HOST, port: env.CODEXIO_PORT });
  const close = installGracefulShutdown(app);

  return { app, close };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void startServer();
}
