import type { Pool, PoolClient } from 'pg';

/**
 * Transaction-local planner settings shared by the SQL passes. A pass plan must not depend on
 * match_items statistics: a run fills match_items while its own jobs plan against stale (often
 * "empty") stats, and a seq scan of match_items per candidate is quadratic (seen at 10M: two pass-1
 * buckets never finished). Index probes are always right here. JIT: per-row SubPlan costs trip its
 * threshold. Pair with `NOT EXISTS (... OFFSET 0)` on match_items in the pass SQL.
 */
export const PASS_SETTINGS = ['SET LOCAL enable_seqscan = off', 'SET LOCAL jit = off'];

/**
 * Runs `fn` in one job transaction: PASS_SETTINGS, per-job advisory lock (a duplicate run of the
 * same job waits instead of hitting the unique index), then `fn(client)`; COMMIT, or ROLLBACK on
 * error. A failed ROLLBACK discards the pooled connection.
 */
export async function inJobTransaction<T>(
  pool: Pool,
  jobId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    for (const setting of PASS_SETTINGS) await client.query(setting);
    await client.query('SELECT pg_advisory_xact_lock(727011, hashtext($1))', [jobId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch((re: unknown) => {
      broken = re instanceof Error ? re : new Error(String(re));
    });
    throw e;
  } finally {
    client.release(broken);
  }
}

/**
 * Replaces a job's auto matches in one job transaction (inJobTransaction): delete this job's
 * previous `auto` matches (items cascade; validated ones are kept), then `sql` with `params`.
 * Returns the rowCount of `sql`.
 */
export async function replaceJobMatches(pool: Pool, jobId: string, sql: string, params: unknown[]): Promise<number> {
  return inJobTransaction(pool, jobId, async (client) => {
    await client.query(`DELETE FROM matches WHERE job_id = $1 AND status = 'auto'`, [jobId]);
    const r = await client.query(sql, params);
    return r.rowCount ?? 0;
  });
}
