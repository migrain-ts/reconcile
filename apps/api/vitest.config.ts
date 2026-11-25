import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['@reconcile/db/globalSetup'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    // The export memory test forces a GC before its baseline (global.gc is undefined without it).
    poolOptions: { forks: { execArgv: ['--expose-gc'] } },
  },
});
