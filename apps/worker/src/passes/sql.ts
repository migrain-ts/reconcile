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
 * R25: (ledger, bank) pairs a human rejected in campaign `$1`, never proposed or matched again.
 * Derived from the items of `rejected` matches (rejectMatch keeps them, inactive): every ledger x
 * bank pair of each rejected match (a rejected group rejects each of its ledger-bank pairs). Tiny
 * (human-made): read through matches_campaign_status_idx and match_items_match_idx. Pass 3 loads it
 * as a set; passes 1 and 2 use notRejectedPair.
 */
export const REJECTED_PAIRS_SQL = `
SELECT rl.transaction_id AS ledger_id, rb.transaction_id AS bank_id
FROM matches rm
JOIN match_items rl ON rl.match_id = rm.id AND rl.side = 'ledger'
JOIN match_items rb ON rb.match_id = rm.id AND rb.side = 'bank'
WHERE rm.campaign_id = $1 AND rm.status = 'rejected'`;

/**
 * R25 SQL condition on a candidate pair (`ledger`, `bank`: SQL id expressions): not a rejected pair.
 * Uncorrelated `NOT IN`, so a hashed SubPlan: the rejected set is read once per statement and each
 * candidate is one hash probe, whatever the statistics (an anti join on it may be planned as a nested
 * loop, candidates x rejected). Ids are NOT NULL, so NOT IN has no NULL pitfall.
 */
export const notRejectedPair = (ledger: string, bank: string): string =>
  `(${ledger}, ${bank}) NOT IN (SELECT ledger_id, bank_id FROM (${REJECTED_PAIRS_SQL}) rp)`;

/**
 * R26: SQL condition, true unless campaign `$1` already has a RESOLVED (accepted | dismissed)
 * anomaly of type `type` whose transaction_ids equal `ids` (bigint[] equality: same ids, same
 * order; every producer emits a deterministic order). `type` / `ids` are SQL expressions of the
 * candidate row, qualified (the subquery's own alias is `ra`). Read through anomalies_campaign_status_idx.
 */
export const notResolvedAnomaly = (type: string, ids: string): string =>
  `NOT EXISTS (SELECT 1 FROM anomalies ra WHERE ra.campaign_id = $1 AND ra.status IN ('accepted', 'dismissed')
     AND ra.type = ${type} AND ra.transaction_ids = ${ids})`;

/**
 * TEST-ONLY hooks (bench chaos test, Task 18): the delay in ms named by env var `name`. 0 (off)
 * unless RECONCILE_TEST_HOOKS=1 AND NODE_ENV=test AND the variable is a positive integer.
 */
export function testHookMs(name: string, env: NodeJS.ProcessEnv = process.env): number {
  if (env.RECONCILE_TEST_HOOKS !== '1' || env.NODE_ENV !== 'test') return 0;
  const ms = Number(env[name]);
  return Number.isInteger(ms) && ms > 0 ? ms : 0;
}

/**
 * Test-only: inJobTransaction sleeps RECONCILE_TEST_JOB_DELAY_MS after the job's body and before
 * COMMIT, so a SIGKILL reliably lands inside a pass job's transaction.
 */
export const testJobDelayMs = (env: NodeJS.ProcessEnv = process.env): number => testHookMs('RECONCILE_TEST_JOB_DELAY_MS', env);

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
    const delay = testJobDelayMs();
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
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
