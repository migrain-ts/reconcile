export interface WorkerConfig {
  databaseUrl: string;
  concurrency: number;
  leaseSeconds: number;
  maxAttempts: number;
  pollMs: number;
}

function posInt(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be an integer >= 1 (got "${raw}")`);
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
  };
}
