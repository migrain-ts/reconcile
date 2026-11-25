import { describe, expect, it } from 'vitest';
import { testJobDelayMs } from './sql.js';

describe('testJobDelayMs (test-only chaos hook)', () => {
  it('is off unless RECONCILE_TEST_HOOKS=1 and NODE_ENV=test and a positive integer delay', () => {
    const on = { RECONCILE_TEST_HOOKS: '1', NODE_ENV: 'test', RECONCILE_TEST_JOB_DELAY_MS: '100' };
    expect(testJobDelayMs(on)).toBe(100);
    expect(testJobDelayMs({ ...on, NODE_ENV: 'production' })).toBe(0);
    expect(testJobDelayMs({ ...on, NODE_ENV: undefined })).toBe(0);
    expect(testJobDelayMs({ ...on, RECONCILE_TEST_HOOKS: undefined })).toBe(0);
    expect(testJobDelayMs({ ...on, RECONCILE_TEST_HOOKS: 'true' })).toBe(0);
    expect(testJobDelayMs({ ...on, RECONCILE_TEST_JOB_DELAY_MS: undefined })).toBe(0);
    expect(testJobDelayMs({ ...on, RECONCILE_TEST_JOB_DELAY_MS: '-5' })).toBe(0);
    expect(testJobDelayMs({ ...on, RECONCILE_TEST_JOB_DELAY_MS: '1.5' })).toBe(0);
    expect(testJobDelayMs({})).toBe(0);
  });
});
