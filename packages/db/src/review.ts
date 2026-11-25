import type { Pool, PoolClient } from 'pg';
import { analyzeTransactions, CampaignNotFoundError, inTx, RunAlreadyActiveError, startRunIn, transitionCampaign } from './campaigns.js';

export type ReviewErrorCode = 'MATCH_REJECTED' | 'ANOMALY_ALREADY_RESOLVED' | 'RUN_ACTIVE';

/** A review action not allowed from the current status (e.g. validating a rejected match). */
export class ReviewStateError extends Error {
  constructor(
    readonly code: ReviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReviewStateError';
  }
}

export class NotFoundError extends Error {
  constructor(
    readonly entity: 'match' | 'anomaly' | 'import',
    readonly id: string,
  ) {
    super(`${entity} ${id} not found`);
    this.name = 'NotFoundError';
  }
}

/**
 * No manual review while the campaign has an active run (ReviewStateError RUN_ACTIVE): pass 3 loads
 * the rejected pairs once per job, so a rejection mid-run could be re-proposed in that run (R25), and
 * validate/resolve would race finalize. Locks the campaign row FOR SHARE first (lock order campaign ->
 * row, as startRun / relaunch / refreshRunStatus): no run can start before this review commits, and
 * FOR SHARE does not conflict with the FOR KEY SHARE of the workers' FK inserts.
 */
async function lockCampaignIdle(c: PoolClient, table: 'matches' | 'anomalies', id: string): Promise<void> {
  const owner = await c.query(`SELECT campaign_id FROM ${table} WHERE id = $1`, [id]);
  if (!owner.rows[0]) throw new NotFoundError(table === 'matches' ? 'match' : 'anomaly', id);
  const camp = await c.query('SELECT status FROM campaigns WHERE id = $1 FOR SHARE', [owner.rows[0].campaign_id]);
  if (camp.rows[0]?.status === 'running') {
    throw new ReviewStateError('RUN_ACTIVE', `campaign ${owner.rows[0].campaign_id} is running; review it once the run ended`);
  }
}

/** Status of a match, row-locked (FOR UPDATE) until the caller's transaction ends; campaign idle. */
async function lockMatch(c: PoolClient, matchId: string): Promise<string> {
  await lockCampaignIdle(c, 'matches', matchId);
  const r = await c.query('SELECT status FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
  if (!r.rows[0]) throw new NotFoundError('match', matchId);
  return r.rows[0].status;
}

/** proposed | auto -> validated; validated -> no-op; rejected -> ReviewStateError('MATCH_REJECTED'). */
export async function validateMatch(pool: Pool, matchId: string): Promise<void> {
  await inTx(pool, async (c) => {
    const status = await lockMatch(c, matchId);
    if (status === 'validated') return;
    if (status === 'rejected') throw new ReviewStateError('MATCH_REJECTED', `match ${matchId} is rejected`);
    await c.query(`UPDATE matches SET status = 'validated' WHERE id = $1`, [matchId]);
  });
}

/**
 * proposed | auto | validated -> rejected, its match_items set inactive (the transactions are free
 * again). The items are kept: they define the rejected pairs a later run never re-matches (R25).
 * Already rejected -> no-op.
 */
export async function rejectMatch(pool: Pool, matchId: string): Promise<void> {
  await inTx(pool, async (c) => {
    if ((await lockMatch(c, matchId)) === 'rejected') return;
    await c.query(`UPDATE matches SET status = 'rejected' WHERE id = $1`, [matchId]);
    await c.query('UPDATE match_items SET active = false WHERE match_id = $1', [matchId]);
  });
}

/**
 * open -> accepted | dismissed, with note and resolved_at. The same resolution again -> no-op (the
 * first note is kept); a different one -> ReviewStateError('ANOMALY_ALREADY_RESOLVED'). Any type.
 */
export async function resolveAnomaly(
  pool: Pool,
  anomalyId: string,
  resolution: 'accepted' | 'dismissed',
  note?: string,
): Promise<void> {
  if (resolution !== 'accepted' && resolution !== 'dismissed') throw new RangeError(`invalid resolution ${String(resolution)}`);
  await inTx(pool, async (c) => {
    await lockCampaignIdle(c, 'anomalies', anomalyId);
    const r = await c.query('SELECT status FROM anomalies WHERE id = $1 FOR UPDATE', [anomalyId]);
    if (!r.rows[0]) throw new NotFoundError('anomaly', anomalyId);
    const status: string = r.rows[0].status;
    if (status === resolution) return;
    if (status !== 'open') {
      throw new ReviewStateError('ANOMALY_ALREADY_RESOLVED', `anomaly ${anomalyId} is already ${status}`);
    }
    await c.query('UPDATE anomalies SET status = $2, note = $3, resolved_at = now() WHERE id = $1', [
      anomalyId,
      resolution,
      note ?? null,
    ]);
  });
}

/**
 * New run of a finished campaign (completed | partial | failed -> relaunch -> ready -> running), in
 * ONE transaction: lock the campaign; RunAlreadyActiveError if it is running or has a queued/running
 * run (InvalidTransitionError from any other non-finished status); delete the latest run's auto |
 * proposed matches (items cascade) and its open anomalies; keep validated matches (their active items
 * exclude their transactions from the new run), rejected matches (R25) and resolved anomalies (R26);
 * then startRun.
 */
export async function relaunchCampaign(pool: Pool, campaignId: string): Promise<{ runId: string }> {
  await analyzeTransactions(pool); // R31, outside the transaction
  return inTx(pool, async (c) => {
    const cur = await c.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
    if (!cur.rows[0]) throw new CampaignNotFoundError(campaignId);
    const active = await c.query(
      `SELECT 1 FROM campaign_runs WHERE campaign_id = $1 AND status IN ('queued', 'running') LIMIT 1`,
      [campaignId],
    );
    if (active.rowCount || cur.rows[0].status === 'running') throw new RunAlreadyActiveError(campaignId);
    const next = transitionCampaign(cur.rows[0].status, 'relaunch');
    const latest = await c.query('SELECT max(id) AS id FROM campaign_runs WHERE campaign_id = $1', [campaignId]);
    const runId: string | null = latest.rows[0].id;
    if (runId) {
      await c.query(`DELETE FROM matches WHERE campaign_id = $1 AND run_id = $2 AND status IN ('auto', 'proposed')`, [
        campaignId,
        runId,
      ]);
      await c.query(`DELETE FROM anomalies WHERE campaign_id = $1 AND run_id = $2 AND status = 'open'`, [campaignId, runId]);
    }
    await c.query('UPDATE campaigns SET status = $2 WHERE id = $1', [campaignId, next]);
    return startRunIn(c, campaignId);
  });
}
