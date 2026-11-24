import { parseRuleSet } from '@reconcile/core';
import type { Job } from '@reconcile/db';
import type { JobContext } from '../runtime.js';

/**
 * Pass 1 of one bucket, one set-based statement. Params: $1 campaign, $2 bucket, $3 run, $4 job.
 * Candidates: rows of the bucket with a non-empty reference, not in an active match_item.
 * Key (currency, amount_minor, reference_norm, booked_on); within a key, ledger and bank rows are
 * paired ordinally by id (row_number), the excess of either side stays unmatched. The bucket is a
 * hash of (currency, amount), both part of the key, so both rows of any pair share the bucket and
 * jobs of different buckets never compete for a transaction. Match ids are drawn from the sequence
 * in ledger-id order so one CTE feeds both inserts.
 * `OFFSET 0` keeps NOT EXISTS a correlated SubPlan (one probe of match_items_active_tx_uq per
 * candidate) whatever the match_items statistics: flattened into an anti join, stale stats while the
 * run fills match_items gave seq scans of the whole table, or a quadratic nested loop, per bucket
 * (see also `enable_seqscan = off` in runPass1).
 */
export const PASS1_SQL = `
WITH l AS (
  SELECT t.id, t.currency, t.amount_minor, t.reference_norm, t.booked_on,
         row_number() OVER (PARTITION BY t.currency, t.amount_minor, t.reference_norm, t.booked_on ORDER BY t.id) AS rn
  FROM transactions t
  WHERE t.campaign_id = $1 AND t.side = 'ledger' AND t.bucket = $2 AND t.reference_norm <> ''
    AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
), b AS (
  SELECT t.id, t.currency, t.amount_minor, t.reference_norm, t.booked_on,
         row_number() OVER (PARTITION BY t.currency, t.amount_minor, t.reference_norm, t.booked_on ORDER BY t.id) AS rn
  FROM transactions t
  WHERE t.campaign_id = $1 AND t.side = 'bank' AND t.bucket = $2 AND t.reference_norm <> ''
    AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
), p AS MATERIALIZED (
  SELECT nextval('matches_id_seq') AS match_id, ledger_id, bank_id
  FROM (SELECT l.id AS ledger_id, b.id AS bank_id
        FROM l JOIN b USING (currency, amount_minor, reference_norm, booked_on, rn)
        ORDER BY l.id) s
), m AS (
  INSERT INTO matches (id, campaign_id, run_id, job_id, pass, score, status, kind)
  SELECT match_id, $1, $3, $4, 1, 1, 'auto', 'one_to_one' FROM p
)
INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
SELECT match_id, ledger_id, $1, 'ledger', true FROM p
UNION ALL
SELECT match_id, bank_id, $1, 'bank', true FROM p`;

/**
 * Transaction-local planner settings of PASS1_SQL. The plan must not depend on match_items
 * statistics: a run fills match_items while its own jobs plan against stale (often "empty") stats,
 * and a seq scan of match_items per candidate is quadratic (seen at 10M: two buckets never
 * finished). Index probes are always right here. JIT: per-row SubPlan costs trip its threshold.
 */
export const PASS1_SETTINGS = ['SET LOCAL enable_seqscan = off', 'SET LOCAL jit = off'];

/**
 * Job `pass1`, params `{ bucket }`. One transaction: per-job advisory lock (a duplicate run of the
 * same job waits instead of hitting the unique index), delete this job's previous auto matches
 * (items cascade), insert the new ones. Re-running gives the same pairs.
 */
export async function runPass1({ pool, logger }: JobContext, job: Job): Promise<{ matched: number }> {
  const { bucket } = job.params as { bucket: number };
  const run = await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1 AND campaign_id = $2', [
    job.runId,
    job.campaignId,
  ]);
  if (!run.rows[0]) throw new Error(`run ${job.runId} of campaign ${job.campaignId} not found`);
  const rules = parseRuleSet(run.rows[0].rule_snapshot);
  if (!Number.isInteger(bucket) || bucket < 0 || bucket >= rules.buckets) {
    throw new Error(`invalid bucket ${bucket} (rule set has ${rules.buckets})`);
  }
  const t0 = performance.now();
  const client = await pool.connect();
  let matched: number;
  try {
    await client.query('BEGIN');
    for (const setting of PASS1_SETTINGS) await client.query(setting);
    await client.query('SELECT pg_advisory_xact_lock(727011, hashtext($1))', [job.id]);
    await client.query(`DELETE FROM matches WHERE job_id = $1 AND status = 'auto'`, [job.id]);
    const r = await client.query(PASS1_SQL, [job.campaignId, bucket, job.runId, job.id]);
    await client.query('COMMIT');
    matched = (r.rowCount ?? 0) / 2;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  logger.info({ jobId: job.id, bucket, matched, ms: Math.round(performance.now() - t0) }, 'pass1 done');
  return { matched };
}
