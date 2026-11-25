export interface WorkerConfig {
  databaseUrl: string;
  concurrency: number;
  leaseSeconds: number;
  maxAttempts: number;
  pollMs: number;
  /** null = metrics endpoint off; 0 = ephemeral port. */
  metricsPort: number | null;
  metricsHost: string;
}

function posInt(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be an integer >= 1 (got "${raw}")`);
  return n;
}

/** WORKER_METRICS_PORT: unset -> 9464, '' or 'off' -> null (disabled), else an integer 0..65535. */
function metricsPort(env: NodeJS.ProcessEnv): number | null {
  const raw = env.WORKER_METRICS_PORT;
  if (raw === undefined) return 9464;
  if (raw === '' || raw === 'off') return null;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n > 65535) throw new Error(`WORKER_METRICS_PORT must be 0..65535, '' or 'off' (got "${raw}")`);
  return n;
}

export function parseWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    databaseUrl,
    concurrency: posInt(env, 'WORKER_CONCURRENCY', 2),
    leaseSeconds: posInt(env, 'WORKER_LEASE_SECONDS', 60),
    maxAttempts: posInt(env, 'WORKER_MAX_ATTEMPTS', 3),
    pollMs: posInt(env, 'WORKER_POLL_MS', 500),
    metricsPort: metricsPort(env),
    metricsHost: env.WORKER_METRICS_HOST || '127.0.0.1',
  };
}
