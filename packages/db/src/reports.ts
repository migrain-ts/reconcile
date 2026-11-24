import { ANOMALY_TYPES, type AnomalyType } from '@reconcile/core';
import type { Pool, PoolClient } from 'pg';
import { CampaignNotFoundError } from './campaigns.js';

export interface CampaignCounts {
  /** Transactions of the campaign, both sides. */
  imported: number;
  /** Transactions in an active match_item of an `auto` or `validated` match. */
  matched: number;
  /** Transactions in an active match_item of a `proposed` match (awaiting review). */
  proposed: number;
}

export interface Report extends CampaignCounts {
  /** imported - matched (proposed transactions are unmatched until validated). */
  unmatched: number;
  /** Anomalies of the latest finished run plus resolved ones of any run (R27), every type present (0 when absent). */
  anomalies: Record<AnomalyType, number>;
  /** matched / imported, 0 when imported = 0. */
  matchRate: number;
  /** finished_at - started_at of the latest finished run, null when there is none. */
  durationMs: number | null;
}

/** Current counts of a campaign (definitions R22). Shared by finalize (run_stats) and getReport. */
export async function campaignCounts(db: Pool | PoolClient, campaignId: string): Promise<CampaignCounts> {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM transactions WHERE campaign_id = $1) AS imported,
            count(*) FILTER (WHERE m.status IN ('auto', 'validated')) AS matched,
            count(*) FILTER (WHERE m.status = 'proposed') AS proposed
     FROM matches m JOIN match_items mi ON mi.match_id = m.id AND mi.active
     WHERE m.campaign_id = $1 AND m.status IN ('auto', 'validated', 'proposed')`,
    [campaignId],
  );
  return { imported: Number(rows[0].imported), matched: Number(rows[0].matched), proposed: Number(rows[0].proposed) };
}

export const matchRate = (matched: number, imported: number): number => (imported === 0 ? 0 : matched / imported);

/**
 * Report of a campaign: live counts (campaignCounts), plus the anomalies (latest finished run, status
 * completed or partial, plus resolved ones of any run: R27) and duration of its latest finished run. Throws CampaignNotFoundError for an unknown campaign.
 */
export async function getReport(pool: Pool, campaignId: string): Promise<Report> {
  const c = await pool.query('SELECT 1 FROM campaigns WHERE id = $1', [campaignId]);
  if (!c.rows[0]) throw new CampaignNotFoundError(campaignId);
  const counts = await campaignCounts(pool, campaignId);
  const run = await pool.query(
    `SELECT id, (extract(epoch FROM finished_at - started_at) * 1000)::bigint AS ms FROM campaign_runs
     WHERE campaign_id = $1 AND status IN ('completed', 'partial') ORDER BY id DESC LIMIT 1`,
    [campaignId],
  );
  const anomalies = Object.fromEntries(ANOMALY_TYPES.map((t) => [t, 0])) as Record<AnomalyType, number>;
  // R27: anomalies of the latest finished run, plus resolved ones of any run (kept across relaunches
  // and never re-created, R26, so counted exactly once).
  const a = await pool.query(
    `SELECT type, count(*) AS n FROM anomalies
     WHERE campaign_id = $1 AND (run_id = $2 OR status <> 'open') GROUP BY type`,
    [campaignId, run.rows[0]?.id ?? null],
  );
  for (const r of a.rows) anomalies[r.type as AnomalyType] = Number(r.n);
  const ms = run.rows[0]?.ms;
  return {
    ...counts,
    unmatched: counts.imported - counts.matched,
    anomalies,
    matchRate: matchRate(counts.matched, counts.imported),
    durationMs: ms === undefined || ms === null ? null : Number(ms),
  };
}
