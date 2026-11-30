import { describe, expect, it } from 'vitest';

import { envKey } from '../src/index.js';

describe('envKey', () => {
  it('prefixes a config name with CODEXIO_', () => {
    expect(envKey('DATABASE_URL')).toBe('CODEXIO_DATABASE_URL');
  });
});
