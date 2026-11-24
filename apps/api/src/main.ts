import { resolve } from 'node:path';
import { createPool, runMigrations } from '@reconcile/db';
import { parseApiConfig } from './config.js';
import { buildServer } from './server.js';

let cfg;
try {
  cfg = parseApiConfig(process.env);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

const pool = createPool(cfg.databaseUrl, { max: cfg.poolMax });
await runMigrations(pool);
const app = buildServer(
  { pool, uploadDir: resolve(cfg.uploadDir), maxUploadBytes: cfg.maxUploadBytes },
  { logger: true, corsOrigin: cfg.corsOrigin },
);

let closing = false;
const stop = (code: number) => async () => {
  if (closing) process.exit(code); // second signal: force exit
  closing = true;
  app.log.info('shutting down');
  try {
    await app.close(); // stops accepting, ends SSE streams, waits for in-flight requests
    await pool.end();
  } catch (err) {
    app.log.error({ err }, 'shutdown failed');
    process.exit(1);
  }
  process.exit(0);
};
process.on('SIGTERM', stop(143));
process.on('SIGINT', stop(130));

await app.listen({ host: cfg.host, port: cfg.port });
