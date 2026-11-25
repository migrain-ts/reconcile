import { PostgreSqlContainer } from '@testcontainers/postgresql';

/** vitest globalSetup: one Postgres 17.11 container per run, shared via RECONCILE_TEST_PG_URL. */
export default async function setup(): Promise<() => Promise<void>> {
  const c = await new PostgreSqlContainer('postgres:17.11').start();
  process.env.RECONCILE_TEST_PG_URL = c.getConnectionUri();
  return async () => {
    await c.stop();
  };
}
