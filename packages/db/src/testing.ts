import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { runMigrations } from './migrate.js';

const ENV = 'RECONCILE_TEST_PG_URL';
let lazy: Promise<string> | undefined;

/** Admin URL of a shared Postgres: from globalSetup (env), else one lazily started container per process. */
async function adminUrl(): Promise<string> {
  if (process.env[ENV]) return process.env[ENV];
  lazy ??= (async () => {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const c = await new PostgreSqlContainer('postgres:17.11').start();
    return c.getConnectionUri(); // container reaped by testcontainers' Ryuk at process exit
  })();
  return lazy;
}

/**
 * Runs fn against a fresh, migrated database; the database is dropped afterwards. `url` is that
 * database's connection string (for child processes, e.g. the bench chaos test's workers).
 */
export async function withTestDb(fn: (pool: pg.Pool, url: string) => Promise<void>): Promise<void> {
  const base = await adminUrl();
  const name = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  const url = new URL(base);
  url.pathname = `/${name}`;
  let pool: pg.Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    await runMigrations(pool);
    await fn(pool, url.toString());
  } finally {
    // Independent cleanup steps: one failure must not skip the others nor mask fn's error.
    // Teardown only: DROP ... WITH (FORCE) may kill a connection still closing after pool.end()
    // (57P01), which the pool would re-emit as an uncaught error. Errors during fn stay visible.
    pool?.on('error', () => {});
    await Promise.resolve(pool?.end()).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
}
