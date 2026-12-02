import { z } from 'zod';

/** Codexio env vars are SCREAMING_SNAKE_CASE with a CODEXIO_ prefix (§20.2). */
export const ENV_PREFIX = 'CODEXIO_';

export function envKey<T extends string>(name: T): `CODEXIO_${T}` {
  return `${ENV_PREFIX}${name}`;
}

const postgresUrl = z
  .url()
  .refine(
    (value) => value.startsWith('postgres://') || value.startsWith('postgresql://'),
    'must use the postgres:// or postgresql:// scheme',
  );

/**
 * Boot-time environment contract. Add a variable here only when a step first
 * needs it, so a missing or misspelled value fails at startup instead of at the
 * first request. Values are never included in validation errors.
 */
export const envSchema = z
  .strictObject({
    [envKey('NODE_ENV')]: z.enum(['development', 'test', 'production']).default('development'),
    [envKey('HOST')]: z.string().min(1).default('0.0.0.0'),
    [envKey('PORT')]: z.coerce.number().int().min(1).max(65_535).default(3000),
    [envKey('AUTH_RATE_LIMIT_IP_PER_MINUTE')]: z.coerce.number().int().min(1).max(1000).default(20),
    [envKey('DATABASE_URL')]: postgresUrl,
    [envKey('REFRESH_TOKEN_TTL_SECONDS')]: z.coerce
      .number()
      .int()
      .min(3600)
      .max(7776000)
      .default(2592000),
    [envKey('REFRESH_COOKIE_NAME')]: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_-]*$/)
      .default('codexio_refresh'),
    [envKey('REFRESH_COOKIE_SECURE')]: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    [envKey('REDIS_URL')]: z.url().optional(),
    [envKey('LOG_LEVEL')]: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    [envKey('OTEL_EXPORTER_OTLP_ENDPOINT')]: z.url().optional(),
  })
  .superRefine((env, context) => {
    if (env.CODEXIO_NODE_ENV === 'production' && !env.CODEXIO_REFRESH_COOKIE_SECURE) {
      context.addIssue({
        code: 'custom',
        path: [envKey('REFRESH_COOKIE_SECURE')],
        message: 'must be true in production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface EnvIssue {
  /** The CODEXIO_* variable name, or `(environment)` for a schema-level issue. */
  readonly variable: string;
  readonly message: string;
}

export class EnvValidationError extends Error {
  readonly issues: readonly EnvIssue[];

  constructor(issues: readonly EnvIssue[]) {
    const details = issues.map((issue) => `  - ${issue.variable}: ${issue.message}`).join('\n');
    super(
      `Invalid environment configuration:\n${details}\n` +
        'Refusing to start. Set the CODEXIO_* variables above; values are never printed.',
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

function pickPrefixed(source: EnvSource): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith(ENV_PREFIX) && value !== undefined) {
      picked[key] = value;
    }
  }
  return picked;
}

function toIssues(error: z.ZodError): EnvIssue[] {
  return error.issues.flatMap((issue): EnvIssue[] => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        variable: key,
        message: 'is not a recognized configuration variable',
      }));
    }

    const variable = issue.path.length > 0 ? issue.path.join('.') : '(environment)';
    const isMissing = issue.code === 'invalid_type' && issue.message.includes('received undefined');

    return [
      {
        variable,
        message: isMissing ? 'is required but not set' : issue.message,
      },
    ];
  });
}

/**
 * Validate the CODEXIO_* variables and return a typed config object.
 *
 * Throws {@link EnvValidationError} listing every problem by variable name
 * (never by value), so a process can refuse to start with a useful message.
 */
export function loadEnv(source: EnvSource): Env {
  const result = envSchema.safeParse(pickPrefixed(source));
  if (!result.success) {
    throw new EnvValidationError(toIssues(result.error));
  }
  return result.data;
}
