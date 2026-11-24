import { randomUUID } from 'node:crypto';
import { defaultRuleSet, parseRuleSet } from '@reconcile/core';
import type { RuleSet } from '@reconcile/core';
import type { Pool } from 'pg';
import { enqueue } from './jobs.js';
import { planJobs } from './planner.js';

export type CampaignStatus = 'draft' | 'ready' | 'running' | 'completed' | 'partial' | 'failed';
export type CampaignEvent =
  | 'imports_done'
  | 'run_started'
  | 'run_completed'
  | 'run_partial'
  | 'run_failed'
  | 'relaunch';

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: CampaignStatus,
    readonly event: CampaignEvent,
  ) {
    super(`invalid campaign transition: ${from} --${event}-->`);
    this.name = 'InvalidTransitionError';
  }
}

export class RunAlreadyActiveError extends Error {
  constructor(campaignId: string) {
    super(`campaign ${campaignId} already has an active run`);
    this.name = 'RunAlreadyActiveError';
  }
}

const TRANSITIONS: Record<string, CampaignStatus> = {
  'draft:imports_done': 'ready',
  'ready:imports_done': 'ready',
  'ready:run_started': 'running',
  'running:run_completed': 'completed',
  'running:run_partial': 'partial',
  'running:run_failed': 'failed',
  'completed:relaunch': 'ready',
  'partial:relaunch': 'ready',
  'failed:relaunch': 'ready',
};

export function transitionCampaign(current: CampaignStatus, event: CampaignEvent): CampaignStatus {
  const next = TRANSITIONS[`${current}:${event}`];
  if (!next) throw new InvalidTransitionError(current, event);
  return next;
}

/** Runs fn in a transaction on a dedicated connection. */
async function inTx<T>(pool: Pool, fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function createCampaign(
  pool: Pool,
  input: { name: string; ruleSet?: RuleSet },
): Promise<{ id: string }> {
  const rules = parseRuleSet(input.ruleSet ?? defaultRuleSet);
  return inTx(pool, async (c) => {
    const rs = await c.query(`INSERT INTO rule_sets (name, definition) VALUES ($1, $2) RETURNING id`, [
      `campaign-${randomUUID()}`,
      JSON.stringify(rules),
    ]);
    const r = await c.query(`INSERT INTO campaigns (name, rule_set_id) VALUES ($1, $2) RETURNING id`, [
      input.name,
      rs.rows[0].id,
    ]);
    return { id: r.rows[0].id };
  });
}

/** Applies imports_done when all imports are done and both sides have one; returns the status. */
export async function markImportsDone(pool: Pool, campaignId: string): Promise<CampaignStatus> {
  const { rows } = await pool.query(
    `UPDATE campaigns c SET status = 'ready'
     WHERE c.id = $1 AND c.status IN ('draft', 'ready')
       AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.campaign_id = c.id AND i.status <> 'done')
       AND EXISTS (SELECT 1 FROM imports i WHERE i.campaign_id = c.id AND i.side = 'ledger')
       AND EXISTS (SELECT 1 FROM imports i WHERE i.campaign_id = c.id AND i.side = 'bank')
     RETURNING status`,
    [campaignId],
  );
  if (rows[0]) return rows[0].status;
  const cur = await pool.query('SELECT status FROM campaigns WHERE id = $1', [campaignId]);
  return cur.rows[0].status;
}

/** Atomic: lock campaign, snapshot rules, create the run, plan and enqueue its jobs. */
export async function startRun(pool: Pool, campaignId: string): Promise<{ runId: string }> {
  return inTx(pool, async (client) => {
    const c = await client.query(
      `SELECT c.status, rs.definition FROM campaigns c
       LEFT JOIN rule_sets rs ON rs.id = c.rule_set_id
       WHERE c.id = $1 FOR UPDATE OF c`,
      [campaignId],
    );
    if (!c.rows[0]) throw new Error(`campaign ${campaignId} not found`);
    const status: CampaignStatus = c.rows[0].status;
    const active = await client.query(
      `SELECT 1 FROM campaign_runs WHERE campaign_id = $1 AND status IN ('queued', 'running') LIMIT 1`,
      [campaignId],
    );
    if (active.rowCount || status === 'running') throw new RunAlreadyActiveError(campaignId);
    const next = transitionCampaign(status, 'run_started');
    const rules = parseRuleSet(c.rows[0].definition ?? defaultRuleSet);
    const run = await client.query(
      `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot, started_at)
       VALUES ($1, 'running', $2, now()) RETURNING id`,
      [campaignId, JSON.stringify(rules)],
    );
    const runId: string = run.rows[0].id;
    const m = await client.query(
      `SELECT DISTINCT to_char(date_trunc('month', booked_on), 'YYYY-MM-DD') AS month
       FROM transactions WHERE campaign_id = $1 ORDER BY 1`,
      [campaignId],
    );
    await enqueue(client, planJobs(runId, campaignId, rules, m.rows.map((r) => r.month)));
    await client.query('UPDATE campaigns SET status = $2 WHERE id = $1', [campaignId, next]);
    return { runId };
  });
}

/** Derives the final run status from its jobs; updates run and campaign. Idempotent. */
export async function refreshRunStatus(
  pool: Pool,
  runId: string,
): Promise<'completed' | 'partial' | 'failed'> {
  const { rows } = await pool.query(
    `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'failed') AS failed
     FROM jobs WHERE run_id = $1`,
    [runId],
  );
  const total = Number(rows[0].total);
  const failed = Number(rows[0].failed);
  const status = total > 0 && failed === total ? 'failed' : failed > 0 ? 'partial' : 'completed';
  await inTx(pool, async (client) => {
    const r = await client.query(
      `UPDATE campaign_runs SET status = $2, finished_at = COALESCE(finished_at, now())
       WHERE id = $1 RETURNING campaign_id`,
      [runId, status],
    );
    if (!r.rows[0]) throw new Error(`run ${runId} not found`);
    const campaignId = r.rows[0].campaign_id;
    const c = await client.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
    if (c.rows[0].status === 'running') {
      const next = transitionCampaign('running', `run_${status}`);
      await client.query('UPDATE campaigns SET status = $2 WHERE id = $1', [campaignId, next]);
    }
  });
  return status;
}
