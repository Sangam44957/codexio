/** Codexio env vars are SCREAMING_SNAKE_CASE with a CODEXIO_ prefix (§20.2). */
export const ENV_PREFIX = 'CODEXIO_';

export function envKey(name: string): string {
  return `${ENV_PREFIX}${name}`;
}
