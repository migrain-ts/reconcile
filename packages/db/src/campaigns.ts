import { randomUUID } from 'node:crypto';
import { defaultRuleSet, parseRuleSet } from '@reconcile/core';
import type { RuleSet } from '@reconcile/core';
import type { Pool, PoolClient } from 'pg';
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

export class CampaignNotFoundError extends Error {
  constructor(campaignId: string) {
    super(`campaign ${campaignId} not found`);
    this.name = 'CampaignNotFoundError';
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
export async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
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
  if (!cur.rows[0]) throw new CampaignNotFoundError(campaignId);
  return cur.rows[0].status;
}

/**
 * R31: refreshes the planner statistics of `transactions` before a run is started. Without them
 * (right after a load, before autovacuum) pass 1/2 ran 10-80x slower at 100k. Called by every
 * run start path (startRun, relaunchCampaign, the API's POST /runs) BEFORE their transaction, so no
 * lock is held meanwhile. Samples ~30k rows (default statistics target): a few seconds at 10M.
 */
export async function analyzeTransactions(pool: Pool): Promise<void> {
  await pool.query('ANALYZE transactions');
}

/** Atomic: lock campaign, snapshot rules, create the run, plan and enqueue its jobs. */
export async function startRun(pool: Pool, campaignId: string): Promise<{ runId: string }> {
  await analyzeTransactions(pool);
  return inTx(pool, (client) => startRunIn(client, campaignId));
}

/** startRun inside the caller's transaction (relaunchCampaign: cleanup and new run in one commit). */
export async function startRunIn(client: PoolClient, campaignId: string): Promise<{ runId: string }> {
  const c = await client.query(
    `SELECT c.status, rs.definition FROM campaigns c
     LEFT JOIN rule_sets rs ON rs.id = c.rule_set_id
     WHERE c.id = $1 FOR UPDATE OF c`,
    [campaignId],
  );
  if (!c.rows[0]) throw new CampaignNotFoundError(campaignId);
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
}

/**
 * Self-heal (worker sweep): refreshes every run still queued|running that has no queued|running job
 * left, i.e. whose last job ended but whose refreshRunStatus never committed (worker killed right
 * after complete(), connection error...). Returns the ids refreshed. One query on campaign_runs
 * (a handful of rows) + a jobs_run_idx probe each; refreshRunStatus takes its usual campaign -> run
 * locks. A run is created with its jobs in one transaction, so a new run is never seen job-less.
 */
export async function refreshStaleRuns(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT r.id FROM campaign_runs r
     WHERE r.status IN ('queued', 'running')
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.run_id = r.id AND j.status IN ('queued', 'running'))
     ORDER BY r.id`,
  );
  const ids = rows.map((r) => r.id as string);
  for (const id of ids) await refreshRunStatus(pool, id);
  return ids;
}

/**
 * Derives the final run status from its jobs. Returns 'running' (mutating nothing) while any job
 * is queued/running. Otherwise, under locks (campaign then run, like startRun), finalizes the run
 * and moves the campaign out of 'running' only if this is its latest run. Idempotent.
 */
export async function refreshRunStatus(
  pool: Pool,
  runId: string,
): Promise<'running' | 'completed' | 'partial' | 'failed'> {
  const owner = await pool.query('SELECT campaign_id FROM campaign_runs WHERE id = $1', [runId]);
  if (!owner.rows[0]) throw new Error(`run ${runId} not found`);
  const campaignId: string = owner.rows[0].campaign_id;
  // Lock-free early exit while jobs are pending (every job end calls this). Taking FOR UPDATE on the
  // campaign row first waited for every open job transaction, since their FK inserts (matches,
  // anomalies) hold FOR KEY SHARE on it: a lock convoy that serialized pass-3 jobs into waves (1M
  // benchmark, Task 19: 8 worker processes 492 s instead of ~70 s). Safe: each caller reads after its
  // own job's terminal state committed, so the caller of the last job always sees 0 pending.
  const pending = await pool.query(
    `SELECT 1 FROM jobs WHERE run_id = $1 AND status IN ('queued', 'running') LIMIT 1`,
    [runId],
  );
  if (pending.rowCount) return 'running';
  return inTx(pool, async (client) => {
    const c = await client.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
    const run = await client.query('SELECT status FROM campaign_runs WHERE id = $1 FOR UPDATE', [runId]);
    const before: string = run.rows[0].status;
    if (before !== 'running' && before !== 'queued') return before as 'completed' | 'partial' | 'failed';
    const { rows } = await client.query(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE status IN ('queued', 'running')) AS pending,
              count(*) FILTER (WHERE status = 'failed') AS failed
       FROM jobs WHERE run_id = $1`,
      [runId],
    );
    const total = Number(rows[0].total);
    const failed = Number(rows[0].failed);
    if (Number(rows[0].pending) > 0) return 'running';
    const status = total > 0 && failed === total ? 'failed' : failed > 0 ? 'partial' : 'completed';
    await client.query(
      'UPDATE campaign_runs SET status = $2, finished_at = COALESCE(finished_at, now()) WHERE id = $1',
      [runId, status],
    );
    const latest = await client.query('SELECT max(id) AS id FROM campaign_runs WHERE campaign_id = $1', [
      campaignId,
    ]);
    if (latest.rows[0].id === runId && c.rows[0].status === 'running') {
      const next = transitionCampaign('running', `run_${status}`);
      await client.query('UPDATE campaigns SET status = $2 WHERE id = $1', [campaignId, next]);
    }
    return status;
  });
}
