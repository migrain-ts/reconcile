import { describe, expect, it } from 'vitest';
import { parseWorkerConfig } from './config.js';

const url = { DATABASE_URL: 'postgres://x' };

describe('parseWorkerConfig', () => {
  it('applies defaults', () => {
    expect(parseWorkerConfig(url)).toEqual({
      databaseUrl: 'postgres://x',
      concurrency: 2,
      leaseSeconds: 60,
      maxAttempts: 3,
      pollMs: 500,
      metricsPort: 9464,
      metricsHost: '127.0.0.1',
    });
  });

  it('metrics port: 0 = ephemeral, empty or "off" = disabled, invalid rejected', () => {
    expect(parseWorkerConfig({ ...url, WORKER_METRICS_PORT: '0' }).metricsPort).toBe(0);
    expect(parseWorkerConfig({ ...url, WORKER_METRICS_PORT: '9500', WORKER_METRICS_HOST: '0.0.0.0' })).toMatchObject({
      metricsPort: 9500,
      metricsHost: '0.0.0.0',
    });
    expect(parseWorkerConfig({ ...url, WORKER_METRICS_PORT: '' }).metricsPort).toBeNull();
    expect(parseWorkerConfig({ ...url, WORKER_METRICS_PORT: 'off' }).metricsPort).toBeNull();
    for (const v of ['-1', '65536', 'abc', '1.5']) {
      expect(() => parseWorkerConfig({ ...url, WORKER_METRICS_PORT: v })).toThrow(/WORKER_METRICS_PORT/);
    }
  });

  it('accepts valid overrides', () => {
    expect(
      parseWorkerConfig({
        ...url,
        WORKER_CONCURRENCY: '4',
        WORKER_LEASE_SECONDS: '30',
        WORKER_MAX_ATTEMPTS: '5',
        WORKER_POLL_MS: '100',
      }),
    ).toMatchObject({ concurrency: 4, leaseSeconds: 30, maxAttempts: 5, pollMs: 100 });
  });

  it.each(['abc', '0', '-1', '1.5'])('rejects %s naming the variable', (v) => {
    expect(() => parseWorkerConfig({ ...url, WORKER_CONCURRENCY: v })).toThrow(/WORKER_CONCURRENCY/);
    expect(() => parseWorkerConfig({ ...url, WORKER_POLL_MS: v })).toThrow(/WORKER_POLL_MS/);
  });

  it('requires DATABASE_URL', () => {
    expect(() => parseWorkerConfig({})).toThrow(/DATABASE_URL/);
  });
});
