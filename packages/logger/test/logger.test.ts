import { describe, expect, it } from 'vitest';

import { createLogger, REDACTED, SERVICE_NAME, withRequestId } from '../src/index.js';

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

describe('createLogger', () => {
  it('emits JSON with service and request_id', () => {
    const { stream, lines } = capture();
    const logger = withRequestId(createLogger({ destination: stream }), 'req-123');

    logger.info('hello');

    expect(lines).toHaveLength(1);
    const line = parse(lines[0] ?? '');
    expect(line['service']).toBe(SERVICE_NAME);
    expect(line['request_id']).toBe('req-123');
    expect(line['msg']).toBe('hello');
    expect(line['ts']).toBeTypeOf('number');
  });

  it('redacts a top-level password and never writes its value', () => {
    const { stream, lines } = capture();
    const logger = createLogger({ destination: stream });

    logger.info({ password: 'super-secret' }, 'login attempt');

    expect(parse(lines[0] ?? '')['password']).toBe(REDACTED);
    expect(lines[0]).not.toContain('super-secret');
  });

  it('redacts nested passwords, tokens and source code', () => {
    const { stream, lines } = capture();
    const logger = createLogger({ destination: stream });

    logger.info(
      {
        body: { password: 'hunter2', access_token: 'tok-abc' },
        req: { headers: { cookie: 'session=xyz' } },
        res: { headers: { 'set-cookie': ['codexio_refresh=secret'] } },
        run: { source: 'print(1)' },
      },
      'request',
    );

    const line = lines[0] ?? '';
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('tok-abc');
    expect(line).not.toContain('session=xyz');
    expect(line).not.toContain('codexio_refresh=secret');
    expect(line).not.toContain('print(1)');
    expect(line).toContain(REDACTED);
  });

  it('honours a custom service name and log level', () => {
    const { stream, lines } = capture();
    const logger = createLogger({ service: 'api', level: 'warn', destination: stream });

    logger.debug('hidden');
    logger.warn('shown');

    expect(lines).toHaveLength(1);
    expect(parse(lines[0] ?? '')['service']).toBe('api');
  });
});
