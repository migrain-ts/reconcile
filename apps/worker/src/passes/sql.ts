import type { Pool } from 'pg';

/**
 * Transaction-local planner settings shared by the SQL passes. A pass plan must not depend on
 * match_items statistics: a run fills match_items while its own jobs plan against stale (often
 * "empty") stats, and a seq scan of match_items per candidate is quadratic (seen at 10M: two pass-1
 * buckets never finished). Index probes are always right here. JIT: per-row SubPlan costs trip its
 * threshold. Pair with `NOT EXISTS (... OFFSET 0)` on match_items in the pass SQL.
 */
export const PASS_SETTINGS = ['SET LOCAL enable_seqscan = off', 'SET LOCAL jit = off'];

/**
 * Replaces a job's auto matches in one transaction: PASS_SETTINGS, per-job advisory lock (a
 * duplicate run of the same job waits instead of hitting the unique index), delete this job's
 * previous `auto` matches (items cascade; validated ones are kept), then `sql` with `params`.
 * Returns the rowCount of `sql`. A failed ROLLBACK discards the pooled connection.
 */
export async function replaceJobMatches(pool: Pool, jobId: string, sql: string, params: unknown[]): Promise<number> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    for (const setting of PASS_SETTINGS) await client.query(setting);
    await client.query('SELECT pg_advisory_xact_lock(727011, hashtext($1))', [jobId]);
    await client.query(`DELETE FROM matches WHERE job_id = $1 AND status = 'auto'`, [jobId]);
    const r = await client.query(sql, params);
    await client.query('COMMIT');
    return r.rowCount ?? 0;
  } catch (e) {
    await client.query('ROLLBACK').catch((re: unknown) => {
      broken = re instanceof Error ? re : new Error(String(re));
    });
    throw e;
  } finally {
    client.release(broken);
  }
}
