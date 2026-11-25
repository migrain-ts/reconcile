import { resolve } from 'node:path';
import { createLogger, createMetrics, initTracing, loggerOptions } from '@reconcile/core/observability';
import { createPool, runMigrations } from '@reconcile/db';
import { parseApiConfig } from './config.js';
import { buildServer } from './server.js';

let cfg;
try {
  cfg = parseApiConfig(process.env);
} catch (e) {
  createLogger().fatal(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

const stopTracing = await initTracing('reconcile-api'); // no-op unless OTEL_EXPORTER_OTLP_ENDPOINT

const pool = createPool(cfg.databaseUrl, { max: cfg.poolMax });
await runMigrations(pool);
const app = buildServer(
  { pool, uploadDir: resolve(cfg.uploadDir), maxUploadBytes: cfg.maxUploadBytes },
  { logger: loggerOptions(), corsOrigin: cfg.corsOrigin, metrics: createMetrics() },
);

let closing = false;
const stop = (code: number) => async () => {
  if (closing) process.exit(code); // second signal: force exit
  closing = true;
  app.log.info('shutting down');
  let exitCode = 0;
  try {
    await app.close(); // stops accepting, ends SSE streams, waits for in-flight requests
  } catch (err) {
    app.log.error({ err }, 'shutdown failed');
    exitCode = 1;
  } finally {
    try {
      await stopTracing?.(); // flush pending spans; a failure is logged, not fatal
    } catch (err) {
      app.log.error({ err }, 'tracing shutdown failed');
    }
    await pool.end().catch((err) => {
      app.log.error({ err }, 'pool end failed');
      exitCode = 1;
    });
  }
  process.exit(exitCode);
};
process.on('SIGTERM', stop(143));
process.on('SIGINT', stop(130));

await app.listen({ host: cfg.host, port: cfg.port });
