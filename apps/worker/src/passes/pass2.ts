import { parseRuleSet, type RuleSet } from '@reconcile/core';
import type { Job } from '@reconcile/db';
import type { JobContext } from '../runtime.js';
import { replaceJobMatches } from './sql.js';

/**
 * Pass 2 (tolerances) of one month, one set-based statement. Params: $1 campaign, $2 month start
 * ('YYYY-MM-01'), $3 dateWindowDays (w), $4 amountAbsMinor, $5 amountPct, $6 run, $7 job.
 *
 * Candidate pair (ledger l, bank b), both with a non-empty reference and not in an active match_item:
 * same currency, same reference_norm, |l.date - b.date| <= w and
 * |l.amount - b.amount| <= max(amountAbsMinor, amountPct * |l.amount|), computed in numeric (exact
 * decimal: no float, no rounding; amountPct is a fraction, 0.01 = 1%).
 * Matched: only mutual unique bests. Candidates rank by (|delta amount|, |delta days|); a pair is
 * kept when it is rank 1 for its ledger AND for its bank and neither has another candidate at that
 * same (delta amount, delta days) level. A tie at the best level matches nothing (left to pass 3);
 * so no id tie-break is ever needed and the result is deterministic.
 *
 * Ranges. The job owns ledger rows booked in [m0, m1) (m1 = next month start); only those are
 * matched. Their bank candidates lie in [m0 - w, m1 + w). Every ledger that competes for one of
 * those banks lies in [m0 - 2w, m1 + 2w), so that wider ledger range is read for the bank ranking
 * (a ledger of the adjacent month can make a bank ambiguous).
 * Parity safety (planner.ts): pass2 jobs of one phase have months of equal parity, i.e. at least
 * two calendar months apart, so between two same-phase months m and m+2 lies a whole month of
 * >= 28 days >= 2w (w <= 14, validated by the rule set). Hence two concurrent jobs never write the
 * same transaction (ledger months are disjoint; bank ranges end/start within w of their month) and
 * neither reads a row the other may write (ledger reads stop within 2w of the month, before the
 * other job's ledger month; bank reads likewise): no lock, no conflict on the unique index.
 * Adjacent months run in different phases (barrier), so a bank near a month edge taken by the
 * earlier phase is simply excluded by the later one.
 *
 * Planner guard: `NOT EXISTS (... OFFSET 0)` + PASS_SETTINGS, as in pass 1 (stale match_items stats).
 */
export const PASS2_SQL = `
WITH l AS (
  SELECT t.id, t.currency, t.reference_norm, t.amount_minor, t.booked_on
  FROM transactions t
  WHERE t.campaign_id = $1 AND t.side = 'ledger'
    AND t.booked_on >= $2::date - 2 * $3::int
    AND t.booked_on < ($2::date + interval '1 month')::date + 2 * $3::int
    AND t.reference_norm <> ''
    AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
), b AS (
  SELECT t.id, t.currency, t.reference_norm, t.amount_minor, t.booked_on
  FROM transactions t
  WHERE t.campaign_id = $1 AND t.side = 'bank'
    AND t.booked_on >= $2::date - $3::int
    AND t.booked_on < ($2::date + interval '1 month')::date + $3::int
    AND t.reference_norm <> ''
    AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
), c AS (
  SELECT l.id AS lid, b.id AS bid,
         l.booked_on >= $2::date AND l.booked_on < ($2::date + interval '1 month')::date AS own,
         abs(l.amount_minor::numeric - b.amount_minor) AS da,
         abs(l.booked_on - b.booked_on) AS dd
  FROM l JOIN b ON b.currency = l.currency AND b.reference_norm = l.reference_norm
  WHERE abs(l.booked_on - b.booked_on) <= $3::int
    AND abs(l.amount_minor::numeric - b.amount_minor) <= greatest($4::numeric, abs(l.amount_minor::numeric) * $5::numeric)
), r AS (
  SELECT lid, bid, own,
         rank() OVER (PARTITION BY lid ORDER BY da, dd) AS l_rank,
         count(*) OVER (PARTITION BY lid, da, dd) AS l_ties,
         rank() OVER (PARTITION BY bid ORDER BY da, dd) AS b_rank,
         count(*) OVER (PARTITION BY bid, da, dd) AS b_ties
  FROM c
), p AS MATERIALIZED (
  SELECT nextval('matches_id_seq') AS match_id, ledger_id, bank_id
  FROM (SELECT lid AS ledger_id, bid AS bank_id FROM r
        WHERE own AND l_rank = 1 AND l_ties = 1 AND b_rank = 1 AND b_ties = 1
        ORDER BY lid) s
), m AS (
  INSERT INTO matches (id, campaign_id, run_id, job_id, pass, score, status, kind)
  SELECT match_id, $1, $6, $7, 2, 0.9, 'auto', 'one_to_one' FROM p
)
INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
SELECT match_id, ledger_id, $1, 'ledger', true FROM p
UNION ALL
SELECT match_id, bank_id, $1, 'bank', true FROM p`;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])-01$/;

/** Bind parameters of PASS2_SQL for a job; throws on a month that is not 'YYYY-MM-01'. */
export function pass2Params(job: Job, rules: RuleSet): unknown[] {
  const { month } = job.params as { month: unknown };
  if (typeof month !== 'string' || !MONTH.test(month)) throw new Error(`invalid month ${String(month)} (want YYYY-MM-01)`);
  const t = rules.passes.tolerance;
  // amountPct goes to SQL as decimal text (numeric), so the product with the amount is exact.
  return [job.campaignId, month, t.dateWindowDays, String(t.amountAbsMinor), String(t.amountPct), job.runId, job.id];
}

/**
 * Job `pass2`, params `{ month }`. One transaction (replaceJobMatches): planner guard, per-job
 * advisory lock, delete this job's previous auto matches, insert the new ones. Re-running gives the
 * same pairs.
 */
export async function runPass2({ pool, logger }: JobContext, job: Job): Promise<{ matched: number }> {
  const run = await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1 AND campaign_id = $2', [
    job.runId,
    job.campaignId,
  ]);
  if (!run.rows[0]) throw new Error(`run ${job.runId} of campaign ${job.campaignId} not found`);
  const params = pass2Params(job, parseRuleSet(run.rows[0].rule_snapshot));
  const t0 = performance.now();
  const matched = (await replaceJobMatches(pool, job.id, PASS2_SQL, params)) / 2;
  logger.info({ jobId: job.id, month: params[1], matched, ms: Math.round(performance.now() - t0) }, 'pass2 done');
  return { matched };
}
