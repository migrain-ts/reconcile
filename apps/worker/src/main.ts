import { createPool } from '@reconcile/db';
import { handlers } from './handlers/index.js';
import { runWorker } from './runtime.js';

const num = (name: string, def: number): number => Number(process.env[name] ?? def);

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = createPool(url);
const ac = new AbortController();
process.on('SIGTERM', () => ac.abort());
process.on('SIGINT', () => ac.abort());

await runWorker({
  pool,
  handlers,
  concurrency: num('WORKER_CONCURRENCY', 2),
  leaseSeconds: num('WORKER_LEASE_SECONDS', 60),
  maxAttempts: num('WORKER_MAX_ATTEMPTS', 3),
  pollMs: num('WORKER_POLL_MS', 500),
  signal: ac.signal,
});
await pool.end();
