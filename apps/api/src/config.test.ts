import { describe, expect, it } from 'vitest';
import { parseApiConfig } from './config.js';

describe('parseApiConfig', () => {
  const base = { DATABASE_URL: 'postgres://x', UPLOAD_DIR: '/data/uploads' };

  it('applies defaults', () => {
    expect(parseApiConfig(base)).toEqual({
      databaseUrl: 'postgres://x',
      host: '127.0.0.1',
      port: 3000,
      uploadDir: '/data/uploads',
      maxUploadBytes: 10 * 1024 ** 3,
      corsOrigin: [],
      poolMax: 10,
    });
  });

  it('parses overrides; empty strings count as unset', () => {
    const c = parseApiConfig({ ...base, PORT: '8080', HOST: '0.0.0.0', CORS_ORIGIN: 'http://a, http://b', UPLOAD_MAX_BYTES: '1000', API_POOL_MAX: '' });
    expect(c).toMatchObject({ port: 8080, host: '0.0.0.0', corsOrigin: ['http://a', 'http://b'], maxUploadBytes: 1000, poolMax: 10 });
  });

  it('rejects missing or invalid values', () => {
    expect(() => parseApiConfig({ UPLOAD_DIR: '/u' })).toThrow(/DATABASE_URL/);
    expect(() => parseApiConfig({ DATABASE_URL: 'x' })).toThrow(/UPLOAD_DIR/);
    expect(() => parseApiConfig({ ...base, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => parseApiConfig({ ...base, UPLOAD_MAX_BYTES: '0' })).toThrow(/UPLOAD_MAX_BYTES/);
  });
});
