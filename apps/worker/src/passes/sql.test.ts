import { describe, expect, it } from 'vitest';
import { testHookMs, testJobDelayMs } from './sql.js';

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

  it('testHookMs reads the named variable under the same gate (RECONCILE_TEST_POST_COMMIT_DELAY_MS)', () => {
    const name = 'RECONCILE_TEST_POST_COMMIT_DELAY_MS';
    const on = { RECONCILE_TEST_HOOKS: '1', NODE_ENV: 'test', [name]: '200' };
    expect(testHookMs(name, on)).toBe(200);
    expect(testHookMs(name, { ...on, NODE_ENV: 'production' })).toBe(0);
    expect(testHookMs(name, { ...on, RECONCILE_TEST_HOOKS: '0' })).toBe(0);
    expect(testHookMs(name, { ...on, [name]: '0' })).toBe(0);
    expect(testHookMs(name, { RECONCILE_TEST_HOOKS: '1', NODE_ENV: 'test', RECONCILE_TEST_JOB_DELAY_MS: '100' })).toBe(0);
  });
});
