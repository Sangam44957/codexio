import pino, { type DestinationStream, type LevelWithSilent, type Logger } from 'pino';

export type { Logger } from 'pino';

/** Fixed value of the `service` field on every line (§11.3). */
export const SERVICE_NAME = 'codexio';

/** Replacement written by pino for every redacted value. */
export const REDACTED = '[Redacted]';

/** Secret keys that must never reach a log sink (§11.2, §11.3). */
const SECRET_KEYS = [
  'password',
  'password_hash',
  'token',
  'access_token',
  'refresh_token',
  'authorization',
  'cookie',
  'source',
] as const;

/** Known nested shapes; add a container here when a new caller logs secrets. */
const SECRET_CONTAINERS = [
  'body',
  'req.body',
  'req.headers',
  'input',
  'params',
  'query',
  'run',
  'upstream',
] as const;

/**
 * pino redaction paths: top level, one level of wildcard, and the known nested
 * containers. pino supports only single `*` wildcards, not recursive `**`.
 */
export const REDACT_PATHS: readonly string[] = [
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`]),
  ...SECRET_CONTAINERS.flatMap((container) => SECRET_KEYS.map((key) => `${container}.${key}`)),
  '["set-cookie"]',
  'headers["set-cookie"]',
  'res.headers["set-cookie"]',
];

export interface LoggerOptions {
  readonly service?: string;
  readonly level?: LevelWithSilent;
  readonly destination?: DestinationStream;
}

/**
 * JSON logger with a stable `service` field, `ts` timestamps and a redaction
 * list. Pass `destination` only in tests; production uses stdout.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      base: { service: options.service ?? SERVICE_NAME },
      redact: { paths: [...REDACT_PATHS], censor: REDACTED },
      timestamp: () => `,"ts":${String(Date.now())}`,
    },
    options.destination,
  );
}

/** Bind a request ID so every line in a request carries the same correlation key. */
export function withRequestId(logger: Logger, requestId: string): Logger {
  return logger.child({ request_id: requestId });
}
