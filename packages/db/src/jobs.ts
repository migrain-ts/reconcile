import type { Pool, PoolClient } from 'pg';
import { refreshRunStatus } from './campaigns.js';

export type JobKind = 'import' | 'pass1' | 'pass2' | 'pass3' | 'finalize';

export interface Job {
  id: string;
  runId: string | null;
  campaignId: string;
  kind: JobKind;
  phase: number;
  params: unknown;
  attempts: number;
}

export interface NewJob {
  runId: string | null;
  campaignId: string;
  kind: JobKind;
  phase: number;
  params: unknown;
}

/** Inserts all jobs (status queued) in a single statement. */
export async function enqueue(db: Pool | PoolClient, jobs: NewJob[]): Promise<void> {
  if (jobs.length === 0) return;
  await db.query(
    `INSERT INTO jobs (run_id, campaign_id, kind, phase, params)
     SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::int[], $5::jsonb[])`,
    [
      jobs.map((j) => j.runId),
      jobs.map((j) => j.campaignId),
      jobs.map((j) => j.kind),
      jobs.map((j) => j.phase),
      jobs.map((j) => JSON.stringify(j.params)),
    ],
  );
}

/**
 * Atomically claims the next job (lowest phase, then id). Expired leases at maxAttempts are
 * failed first. A job of a run is claimable only if no job of the same run with a lower phase
 * is queued or running.
 */
export async function claimNext(
  pool: Pool,
  workerId: string,
  leaseSeconds: number,
  maxAttempts: number,
): Promise<Job | null> {
  // An expired `import` job (e.g. a poison file OOM-killing the worker each time) never reached the
  // handler's catch: its import is failed in the same statement, else it stayed 'running' forever
  // (retry/delete need 'failed', POST /runs waits for it). The reason is in jobs.error.
  const expired = await pool.query(
    `WITH f AS (
       UPDATE jobs SET status = 'failed', error = 'lease expired after max attempts'
       WHERE status = 'running' AND lease_until < now() AND attempts >= $1
       RETURNING run_id, kind, params),
     imp AS (
       UPDATE imports SET status = 'failed'
       WHERE id IN (SELECT (params->>'importId')::bigint FROM f WHERE kind = 'import') AND status <> 'done')
     SELECT run_id FROM f`,
    [maxAttempts],
  );
  // R32: no worker slot ends these jobs, so refresh their runs here (else a run whose last job died
  // this way stays 'running' until the worker's stale-run sweep). Best effort: never fails the claim.
  try {
    const runIds = [...new Set(expired.rows.map((r) => r.run_id as string | null))].filter((x) => x !== null);
    const runs = runIds.length ? await pool.query('SELECT id FROM campaign_runs WHERE id = ANY ($1::bigint[])', [runIds]) : { rows: [] };
    for (const { id: runId } of runs.rows as { id: string }[]) await refreshRunStatus(pool, runId);
  } catch (e) {
    console.error(`run refresh after lease expiry failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { rows } = await pool.query(
    `UPDATE jobs SET status = 'running', worker_id = $1, attempts = attempts + 1,
       lease_until = now() + make_interval(secs => $2), heartbeat_at = now()
     WHERE id = (
       SELECT j.id FROM jobs j
       WHERE (j.status = 'queued'
              OR (j.status = 'running' AND j.lease_until < now() AND j.attempts < $3))
         AND (j.run_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM jobs b
           WHERE b.run_id = j.run_id AND b.phase < j.phase AND b.status IN ('queued', 'running')))
       ORDER BY j.phase, j.id
       LIMIT 1
       FOR UPDATE OF j SKIP LOCKED)
     RETURNING id, run_id, campaign_id, kind, phase, params, attempts`,
    [workerId, leaseSeconds, maxAttempts],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    runId: r.run_id,
    campaignId: r.campaign_id,
    kind: r.kind,
    phase: r.phase,
    params: r.params,
    attempts: r.attempts,
  };
}

/** Extends the lease; false when the worker no longer holds it. */
export async function heartbeat(
  pool: Pool,
  jobId: string,
  workerId: string,
  leaseSeconds: number,
): Promise<boolean> {
  const r = await pool.query(
    `UPDATE jobs SET lease_until = now() + make_interval(secs => $3), heartbeat_at = now()
     WHERE id = $1 AND worker_id = $2 AND status = 'running' AND lease_until >= now()`,
    [jobId, workerId, leaseSeconds],
  );
  return r.rowCount === 1;
}

export async function complete(pool: Pool, jobId: string, workerId: string): Promise<void> {
  await pool.query(
    `UPDATE jobs SET status = 'done', lease_until = NULL, error = NULL
     WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
    [jobId, workerId],
  );
}

/** Back to queued (lease cleared) until maxAttempts is reached, then failed. */
export async function fail(
  pool: Pool,
  jobId: string,
  workerId: string,
  error: string,
  maxAttempts: number,
): Promise<void> {
  await pool.query(
    `UPDATE jobs SET error = $3, lease_until = NULL,
       status = CASE WHEN attempts >= $4 THEN 'failed' ELSE 'queued' END,
       worker_id = CASE WHEN attempts >= $4 THEN worker_id ELSE NULL END
     WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
    [jobId, workerId, error, maxAttempts],
  );
}


/**
 * Ids of the queued jobs claimNext could take now (same phase-barrier predicate), in claim order
 * (phase, id), at most `limit`. Read through `jobs_claim_idx` (status prefix, already in
 * (phase, id) order: no sort), barrier probes on `jobs_run_idx`. The worker's queue lag sampler
 * remembers when it first saw each id claimable (jobs carry no "became claimable" timestamp).
 */
export const CLAIMABLE_IDS_SQL = `
SELECT j.id
FROM jobs j
WHERE j.status = 'queued'
  AND (j.run_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM jobs b
    WHERE b.run_id = j.run_id AND b.phase < j.phase AND b.status IN ('queued', 'running')))
ORDER BY j.phase, j.id
LIMIT $1`;

export async function claimableQueuedJobIds(db: Pool | PoolClient, limit = 1000): Promise<string[]> {
  const { rows } = await db.query(CLAIMABLE_IDS_SQL, [limit]);
  return rows.map((r) => r.id as string);
}
