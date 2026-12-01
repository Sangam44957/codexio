import { EventEmitter } from 'node:events';

import { loadEnv } from '@codexio/config';
import { createLogger, SERVICE_NAME } from '@codexio/logger';
import { describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { installGracefulShutdown } from '../src/server.js';

const env = loadEnv({
  CODEXIO_DATABASE_URL: 'postgres://codexio:codexio@localhost:5432/codexio',
});
const dbReady = () => Promise.resolve(true);

function capture(): { stream: { write(message: string): void }; lines: string[] } {
  const lines: string[] = [];
  return {
    stream: {
      write(message: string): void {
        lines.push(message);
      },
    },
    lines,
  };
}

function parse(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

describe('buildApp', () => {
  it('serves hello and healthz with 200', async () => {
    const { stream } = capture();
    const app = buildApp({ env, logger: createLogger({ destination: stream }), dbCheck: dbReady });

    const hello = await app.inject({ method: 'GET', url: '/' });
    const health = await app.inject({ method: 'GET', url: '/healthz' });

    expect(hello.statusCode).toBe(200);
    expect(hello.json()).toEqual({ hello: 'codexio' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });

    await app.close();
  });

  it('reports ready when the database answers', async () => {
    const { stream } = capture();
    const app = buildApp({
      env,
      logger: createLogger({ destination: stream }),
      dbCheck: dbReady,
    });

    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('returns 503 problem+json when the database is down', async () => {
    const { stream } = capture();
    const app = buildApp({
      env,
      logger: createLogger({ destination: stream }),
      dbCheck: () => Promise.resolve(false),
    });

    const response = await app.inject({ method: 'GET', url: '/readyz' });

    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({
      type: '/problems/database-unavailable',
      code: 'database_unavailable',
      status: 503,
      instance: '/readyz',
    });
    await app.close();
  });

  it('logs service and request_id on each request', async () => {
    const { stream, lines } = capture();
    const app = buildApp({ env, logger: createLogger({ destination: stream }), dbCheck: dbReady });

    await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'request-id': 'req-42' },
    });
    await app.close();

    const logged = lines.map(parse);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.some((line) => line['service'] === SERVICE_NAME)).toBe(true);
    expect(logged.some((line) => line['request_id'] === 'req-42')).toBe(true);
  });

  it('drains in-flight requests on SIGTERM', async () => {
    const { stream } = capture();
    const app = buildApp({ env, logger: createLogger({ destination: stream }), dbCheck: dbReady });

    let release: (() => void) | undefined;
    app.get('/slow', async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true };
    });

    const emitter = new EventEmitter();
    const close = installGracefulShutdown(app, emitter);
    const pending = app.inject({ method: 'GET', url: '/slow' });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    let closed = false;
    const closing = close().then(() => {
      closed = true;
    });
    emitter.emit('SIGTERM');

    expect(closed).toBe(false);
    release?.();
    await pending;
    await closing;
    expect(closed).toBe(true);
  });
});
