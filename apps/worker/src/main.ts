import { createLogger, createMetrics, initTracing } from '@reconcile/core';
import { createPool } from '@reconcile/db';
import { parseWorkerConfig } from './config.js';
import { handlers } from './handlers/index.js';
import { startMetricsServer } from './metricsServer.js';
import { runWorker } from './runtime.js';

const logger = createLogger();
let cfg;
try {
  cfg = parseWorkerConfig(process.env);
} catch (e) {
  logger.fatal(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

const stopTracing = await initTracing('reconcile-worker'); // no-op unless OTEL_EXPORTER_OTLP_ENDPOINT
const metrics = createMetrics();
const metricsServer =
  cfg.metricsPort === null ? null : await startMetricsServer(metrics.registry, { host: cfg.metricsHost, port: cfg.metricsPort });
if (metricsServer) logger.info({ host: cfg.metricsHost, port: metricsServer.port }, 'metrics endpoint listening');

// Per slot: one query connection + one heartbeat; + 1 for the queue lag sampler.
const pool = createPool(cfg.databaseUrl, { max: cfg.concurrency * 2 + 3 });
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
  logger,
  metrics,
});
await metricsServer?.close();
await stopTracing?.();
await pool.end();
