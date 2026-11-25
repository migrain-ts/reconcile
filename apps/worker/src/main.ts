import { createLogger, createMetrics, initTracing } from '@reconcile/core/observability';
import { createPool } from '@reconcile/db';
import { parseWorkerConfig } from './config.js';
import { handlers } from './handlers/index.js';
import { startMetricsServer, type MetricsServer } from './metricsServer.js';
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
let metricsServer: MetricsServer | null = null;
if (cfg.metricsPort !== null) {
  try {
    metricsServer = await startMetricsServer(metrics.registry, { host: cfg.metricsHost, port: cfg.metricsPort });
    logger.info({ host: cfg.metricsHost, port: metricsServer.port }, 'metrics endpoint listening');
  } catch (err) {
    // e.g. EADDRINUSE: keep processing jobs without the endpoint.
    logger.error({ err: String(err), host: cfg.metricsHost, port: cfg.metricsPort }, 'metrics endpoint failed to start; continuing without it');
  }
}

// Per slot: one query connection + one heartbeat; + the queue lag sampler and the stale-run sweep.
const pool = createPool(cfg.databaseUrl, { max: cfg.concurrency * 2 + 3 });
const ac = new AbortController();
const stop = (code: number) => () => {
  if (ac.signal.aborted) process.exit(code); // second signal: force exit
  ac.abort();
};
process.on('SIGTERM', stop(143));
process.on('SIGINT', stop(130));

try {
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
} finally {
  await metricsServer?.close().catch((err) => logger.error({ err: String(err) }, 'metrics endpoint close failed'));
  try {
    await stopTracing?.();
  } catch (err) {
    logger.error({ err: String(err) }, 'tracing shutdown failed');
  }
  await pool.end();
}
