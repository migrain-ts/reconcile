import { ANOMALY_TYPES } from '@reconcile/core';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { CampaignNotFoundError, createCampaign } from './campaigns.js';
import { getReport } from './reports.js';
import { withTestDb } from './testing.js';

const zeroAnomalies = Object.fromEntries(ANOMALY_TYPES.map((t) => [t, 0]));

async function tx(pool: Pool, campaignId: string, side: 'ledger' | 'bank'): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
     VALUES ($1, $2, 1000, 'EUR', '2025-02-10', 0) RETURNING id`,
    [campaignId, side],
  );
  return rows[0].id;
}

async function run(pool: Pool, campaignId: string, status: string, ms: number | null): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO campaign_runs (campaign_id, status, started_at, finished_at)
     VALUES ($1, $2, now() - interval '1 hour', CASE WHEN $3::int IS NULL THEN NULL
             ELSE now() - interval '1 hour' + make_interval(secs => $3::int / 1000.0) END)
     RETURNING id`,
    [campaignId, status, ms],
  );
  return rows[0].id;
}

/** One match of `status` over a fresh ledger + bank pair; items active unless `active` is false. */
async function match(pool: Pool, campaignId: string, status: string, active = true): Promise<void> {
  const l = await tx(pool, campaignId, 'ledger');
  const b = await tx(pool, campaignId, 'bank');
  const m = await pool.query(
    `INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 3, 0.8, $2, 'one_to_one') RETURNING id`,
    [campaignId, status],
  );
  await pool.query(
    `INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
     VALUES ($1, $2, $4, 'ledger', $5), ($1, $3, $4, 'bank', $5)`,
    [m.rows[0].id, l, b, campaignId, active],
  );
}

async function anomaly(pool: Pool, campaignId: string, runId: string, type: string): Promise<void> {
  await pool.query(`INSERT INTO anomalies (campaign_id, run_id, type) VALUES ($1, $2, $3)`, [campaignId, runId, type]);
}

describe('getReport', () => {
  it('empty campaign: all zero, matchRate 0 (not NaN), durationMs null, every anomaly type present', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'empty' });
      expect(await getReport(pool, id)).toEqual({
        imported: 0,
        matched: 0,
        unmatched: 0,
        proposed: 0,
        anomalies: zeroAnomalies,
        matchRate: 0,
        durationMs: null,
      });
    }));

  it('single-side campaign: matchRate 0, no exception', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'ledger only' });
      for (let i = 0; i < 3; i++) await tx(pool, id, 'ledger');
      const r = await getReport(pool, id);
      expect(r).toMatchObject({ imported: 3, matched: 0, unmatched: 3, proposed: 0, matchRate: 0, durationMs: null });
      expect(Number.isFinite(r.matchRate)).toBe(true);
    }));

  it('matches of each status: auto + validated are matched, proposed counted apart, rejected (inactive) unmatched', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'mixed' });
      const other = await createCampaign(pool, { name: 'other' });
      await match(pool, id, 'auto');
      await match(pool, id, 'auto');
      await match(pool, id, 'validated');
      await match(pool, id, 'proposed');
      await match(pool, id, 'rejected', false);
      await tx(pool, id, 'bank'); // orphan
      await match(pool, other.id, 'auto'); // another campaign: ignored
      // imported 11 = 5 pairs + 1 orphan; matched 6 (3 accepted pairs); proposed 2.
      const r = await getReport(pool, id);
      expect(r).toMatchObject({ imported: 11, matched: 6, unmatched: 5, proposed: 2 });
      expect(r.matchRate).toBeCloseTo(6 / 11, 10);
    }));

  it('anomalies and duration of the latest finished run; a running run is ignored', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'runs' });
      const old = await run(pool, id, 'completed', 9000);
      const latest = await run(pool, id, 'partial', 1500);
      const current = await run(pool, id, 'running', null);
      await anomaly(pool, id, old, 'duplicate');
      await anomaly(pool, id, latest, 'orphan_ledger');
      await anomaly(pool, id, latest, 'orphan_ledger');
      await anomaly(pool, id, latest, 'ambiguous');
      await anomaly(pool, id, current, 'currency_diff');
      const r = await getReport(pool, id);
      expect(r.anomalies).toEqual({ ...zeroAnomalies, orphan_ledger: 2, ambiguous: 1 });
      expect(r.durationMs).toBe(1500);
    }));

  it('R27: resolved anomalies of any run are counted once, open ones only from the latest finished run', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'resolved' });
      const old = await run(pool, id, 'completed', 9000);
      const latest = await run(pool, id, 'completed', 1500);
      const current = await run(pool, id, 'running', null);
      await anomaly(pool, id, old, 'duplicate'); // open, old run: not counted
      await anomaly(pool, id, old, 'amount_diff');
      await anomaly(pool, id, old, 'orphan_ledger');
      await anomaly(pool, id, current, 'ambiguous');
      await pool.query(`UPDATE anomalies SET status = 'dismissed' WHERE type IN ('amount_diff', 'ambiguous')`);
      await pool.query(`UPDATE anomalies SET status = 'accepted' WHERE type = 'orphan_ledger'`);
      await anomaly(pool, id, latest, 'orphan_ledger');
      await anomaly(pool, id, latest, 'orphan_bank');
      const r = await getReport(pool, id);
      expect(r.anomalies).toEqual({ ...zeroAnomalies, amount_diff: 1, ambiguous: 1, orphan_ledger: 2, orphan_bank: 1 });
    }));

  it('unknown campaign -> CampaignNotFoundError', () =>
    withTestDb(async (pool) => {
      await expect(getReport(pool, '999999')).rejects.toBeInstanceOf(CampaignNotFoundError);
    }));
});
