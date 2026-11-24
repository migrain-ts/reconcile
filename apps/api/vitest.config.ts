import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { globalSetup: ['@reconcile/db/globalSetup'], testTimeout: 30_000, hookTimeout: 120_000 },
});
