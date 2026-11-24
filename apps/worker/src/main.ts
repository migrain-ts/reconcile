import { createPool } from '@reconcile/db';
import { parseWorkerConfig } from './config.js';
import { handlers } from './handlers/index.js';
import { runWorker } from './runtime.js';

let cfg;
try {
  cfg = parseWorkerConfig(process.env);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

// Per slot: one query connection + one heartbeat.
const pool = createPool(cfg.databaseUrl, { max: cfg.concurrency * 2 + 2 });
const ac = new AbortController();
const stop = (code: number) => () => {
  if (ac.signal.aborted) process.exit(code); // second signal: force exit
  ac.abort();
};
process.on('SIGTERM', stop(143));
process.on('SIGINT', stop(130));

await runWorker({
  pool,
  handlers,
  concurrency: cfg.concurrency,
  leaseSeconds: cfg.leaseSeconds,
  maxAttempts: cfg.maxAttempts,
  pollMs: cfg.pollMs,
  signal: ac.signal,
});
await pool.end();
