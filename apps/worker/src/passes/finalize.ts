import { parseRuleSet } from '@reconcile/core';
import { campaignCounts, matchRate, type Job } from '@reconcile/db';
import type { JobContext } from '../runtime.js';
import { inJobTransaction, notResolvedAnomaly } from './sql.js';

/**
 * Residue = transactions of the campaign in no active match_item (auto, validated or proposed: a
 * proposed one awaits review and is not an orphan). Built once under the planner guard
 * (PASS_SETTINGS + `NOT EXISTS (... OFFSET 0)`: one probe of match_items_active_tx_uq per row,
 * never an anti-join scan planned on stale stats); transactions_pass2_idx covers every column.
 */
export const RESIDUE_SQL = `
CREATE TEMP TABLE finalize_residue ON COMMIT DROP AS
SELECT t.id, t.side, t.currency, t.amount_minor, t.booked_on, t.reference_norm
FROM transactions t
WHERE t.campaign_id = $1
  AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)`;

/**
 * One orphan anomaly per residue row that is not a duplicate copy (a copy is reported by its
 * `duplicate` anomaly; its unmatched original stays an orphan). $1 campaign, $2 run, $3 job.
 */
export const ORPHANS_SQL = `
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids)
SELECT $1, $2, $3, CASE r.side WHEN 'ledger' THEN 'orphan_ledger' ELSE 'orphan_bank' END, ARRAY[r.id]
FROM finalize_residue r
WHERE NOT EXISTS (SELECT 1 FROM finalize_dup d WHERE d.id = r.id)
  AND ${notResolvedAnomaly(`CASE r.side WHEN 'ledger' THEN 'orphan_ledger' ELSE 'orphan_bank' END`, 'ARRAY[r.id]')}
ORDER BY r.id`;

/**
 * currency_diff: residue ledger l and bank b with the same non-empty reference_norm, the same
 * amount_minor, |days| <= $4 (tolerance.dateWindowDays) and different currencies. Only unique
 * pairs (l has one such b and b one such l), as pass 2's R19; multi-candidate cases are ignored.
 */
export const CURRENCY_DIFF_SQL = `
WITH c AS (
  SELECT l.id AS lid, b.id AS bid, l.currency AS lcur, b.currency AS bcur, l.amount_minor,
         b.booked_on - l.booked_on AS days
  FROM finalize_residue l
  JOIN finalize_residue b ON b.side = 'bank' AND b.reference_norm = l.reference_norm
   AND b.amount_minor = l.amount_minor AND b.currency <> l.currency
  WHERE l.side = 'ledger' AND l.reference_norm <> '' AND abs(b.booked_on - l.booked_on) <= $4::int
), r AS (
  SELECT c.*, count(*) OVER (PARTITION BY lid) AS lc, count(*) OVER (PARTITION BY bid) AS bc FROM c
)
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
SELECT $1, $2, $3, 'currency_diff', ARRAY[lid, bid],
       jsonb_build_object('ledger_currency', lcur, 'bank_currency', bcur, 'amount_minor', amount_minor, 'date_gap_days', days)
FROM r WHERE lc = 1 AND bc = 1 AND ${notResolvedAnomaly(`'currency_diff'`, 'ARRAY[r.lid, r.bid]')} ORDER BY lid`;

/**
 * Duplicate copies (R23), within one side of the campaign. Two keys:
 * - content: (currency, amount_minor, booked_on, reference_norm, counterparty_norm, label_norm),
 *   only for a NON-EMPTY reference_norm (empty never equals empty);
 * - dedup_key (non-null).
 * A row is a copy if a lower id shares one of its keys; `orig` = lowest id of that group (the
 * smaller one if both keys apply, 'content' first on a tie), `n` = that group's size. Groups are
 * per key, not transitively merged across keys. Window partitions sort the text keys with
 * COLLATE "C" (byte order: equality is unchanged, the sort is ~1.7x faster than the locale one).
 */
export const DUPLICATES_TEMP_SQL = `
CREATE TEMP TABLE finalize_dup ON COMMIT DROP AS
WITH c AS (
  SELECT t.id, min(t.id) OVER w AS orig, count(*) OVER w AS n
  FROM transactions t WHERE t.campaign_id = $1 AND t.reference_norm <> ''
  WINDOW w AS (PARTITION BY t.side, t.currency, t.amount_minor, t.booked_on, t.reference_norm COLLATE "C",
                            t.counterparty_norm COLLATE "C", t.label_norm COLLATE "C")
), d AS (
  SELECT t.id, min(t.id) OVER w AS orig, count(*) OVER w AS n
  FROM transactions t WHERE t.campaign_id = $1 AND t.dedup_key IS NOT NULL
  WINDOW w AS (PARTITION BY t.side, t.dedup_key COLLATE "C")
), copies AS (
  SELECT id, orig, n, 'content' AS key FROM c WHERE orig < id
  UNION ALL
  SELECT id, orig, n, 'dedup_key' FROM d WHERE orig < id
)
SELECT DISTINCT ON (id) id, orig, n, key FROM copies ORDER BY id, orig, key`;

/** One `duplicate` anomaly per copy: transaction_ids = {copy}, details {of, key, groupSize}. */
export const DUPLICATES_SQL = `
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
SELECT $1, $2, $3, 'duplicate', ARRAY[f.id], jsonb_build_object('of', f.orig, 'key', f.key, 'groupSize', f.n)
FROM finalize_dup f WHERE ${notResolvedAnomaly(`'duplicate'`, 'ARRAY[f.id]')} ORDER BY f.id`;

/**
 * amount_diff / date_gap: accepted matches (auto | validated) with active items whose amounts
 * (sum bank - sum ledger) or dates (max - min booked_on) differ; one anomaly per match and type.
 * Pass-1 matches are skipped: pass 1 pairs equal amount and date only (delta 0 by construction).
 */
export const MATCH_DIFF_SQL = `
WITH s AS (
  SELECT m.id AS match_id, array_agg(t.id ORDER BY t.id) AS ids,
         coalesce(sum(t.amount_minor) FILTER (WHERE mi.side = 'bank'), 0)
           - coalesce(sum(t.amount_minor) FILTER (WHERE mi.side = 'ledger'), 0) AS amount_delta,
         max(t.booked_on) - min(t.booked_on) AS date_gap
  FROM matches m
  JOIN match_items mi ON mi.match_id = m.id AND mi.active
  JOIN transactions t ON t.id = mi.transaction_id
  WHERE m.campaign_id = $1 AND m.status IN ('auto', 'validated') AND m.pass <> 1
  GROUP BY m.id
), a AS (
  SELECT 'amount_diff' AS type, * FROM s WHERE amount_delta <> 0
  UNION ALL
  SELECT 'date_gap', * FROM s WHERE date_gap <> 0
)
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
SELECT $1, $2, $3, a.type, a.ids,
       jsonb_build_object('match_id', a.match_id, 'amount_delta_minor', a.amount_delta, 'date_gap_days', a.date_gap)
FROM a WHERE ${notResolvedAnomaly('a.type', 'a.ids')} ORDER BY a.type, a.match_id`;

const RUN_STATS_SQL = `
INSERT INTO run_stats (run_id, imported, matched, unmatched, anomalies, match_rate, duration_ms)
SELECT $1, $2, $3, $4, (SELECT count(*) FROM anomalies WHERE campaign_id = $6 AND run_id = $1), $5,
       (SELECT (extract(epoch FROM now() - started_at) * 1000)::bigint FROM campaign_runs WHERE id = $1)
ON CONFLICT (run_id) DO UPDATE SET imported = EXCLUDED.imported, matched = EXCLUDED.matched,
  unmatched = EXCLUDED.unmatched, anomalies = EXCLUDED.anomalies, match_rate = EXCLUDED.match_rate,
  duration_ms = EXCLUDED.duration_ms`;

/**
 * Job `finalize` (phase 6, params `{}`). One job transaction (inJobTransaction: planner guard,
 * per-job advisory lock): delete this job's own OPEN anomalies except `ambiguous` (pass 3 owns those,
 * finalize never touches them; R27: resolved ones survive a replay), build the residue, insert orphan / currency_diff / duplicate /
 * amount_diff / date_gap anomalies, upsert run_stats. Set-based SQL only, nothing streamed to Node.
 * R26: none of these is inserted when the campaign already has a resolved anomaly of the same type
 * and transaction_ids (notResolvedAnomaly, sql.ts).
 * Replay gives the same anomalies. The run status is refreshed by the runtime once this job is
 * terminal (refreshRunStatus needs every job of the run done or failed, this one included).
 */
export async function runFinalize({ pool, logger }: JobContext, job: Job): Promise<{ orphans: number }> {
  const run = await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1 AND campaign_id = $2', [
    job.runId,
    job.campaignId,
  ]);
  if (!run.rows[0]) throw new Error(`run ${job.runId} of campaign ${job.campaignId} not found`);
  const w = parseRuleSet(run.rows[0].rule_snapshot).passes.tolerance.dateWindowDays;
  const ids = [job.campaignId, job.runId, job.id];
  const t0 = performance.now();
  const ms: Record<string, number> = {};
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    const out = await fn();
    ms[name] = Math.round(performance.now() - t);
    return out;
  };
  const stats = await inJobTransaction(pool, job.id, async (c) => {
    await c.query(`DELETE FROM anomalies WHERE job_id = $1 AND type <> 'ambiguous' AND status = 'open'`, [job.id]);
    await timed('residue', () => c.query(RESIDUE_SQL, [job.campaignId]));
    // The guard only matters for the match_items anti-join above; the statements below read the
    // residue temp table (no index) or join whole sets, where hash joins / seq scans are right.
    await c.query('SET LOCAL enable_seqscan = on');
    await c.query('ANALYZE finalize_residue');
    await timed('dupCopies', () => c.query(DUPLICATES_TEMP_SQL, [job.campaignId]));
    await c.query('ANALYZE finalize_dup');
    await timed('duplicates', () => c.query(DUPLICATES_SQL, ids));
    const orphans = (await timed('orphans', () => c.query(ORPHANS_SQL, ids))).rowCount ?? 0;
    await timed('currencyDiff', () => c.query(CURRENCY_DIFF_SQL, [...ids, w]));
    await timed('matchDiffs', () => c.query(MATCH_DIFF_SQL, ids));
    const n = await timed('counts', () => campaignCounts(c, job.campaignId));
    const s = { ...n, unmatched: n.imported - n.matched, matchRate: matchRate(n.matched, n.imported) };
    await c.query(RUN_STATS_SQL, [job.runId, s.imported, s.matched, s.unmatched, s.matchRate, job.campaignId]);
    return { ...s, orphans };
  });
  // R31: the run just filled these tables; fresh statistics for the API listings / export plans.
  // After the commit (ANALYZE needs no transaction); best effort, never fails the job.
  await timed('analyze', () => pool.query('ANALYZE matches, match_items, anomalies')).catch((e: unknown) =>
    logger.warn({ err: String(e) }, 'post-run ANALYZE failed'),
  );
  logger.info({ ...stats, ms, totalMs: Math.round(performance.now() - t0) }, 'finalize done');
  return { orphans: stats.orphans };
}
