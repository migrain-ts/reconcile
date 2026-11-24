import { defaultRuleSet } from '@reconcile/core';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  RunAlreadyActiveError,
  createCampaign,
  markImportsDone,
  refreshRunStatus,
  startRun,
  transitionCampaign,
} from './campaigns.js';
import type { CampaignEvent, CampaignStatus } from './campaigns.js';
import { withTestDb } from './testing.js';

const STATUSES: CampaignStatus[] = ['draft', 'ready', 'running', 'completed', 'partial', 'failed'];
const EVENTS: CampaignEvent[] = [
  'imports_done',
  'run_started',
  'run_completed',
  'run_partial',
  'run_failed',
  'relaunch',
];
const VALID: Record<string, CampaignStatus> = {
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

const status = async (pool: Pool, id: string) =>
  (await pool.query('SELECT status FROM campaigns WHERE id = $1', [id])).rows[0].status;

async function readyCampaign(pool: Pool, months: string[] = []) {
  const { id } = await createCampaign(pool, { name: 'c' });
  for (const [i, m] of months.entries()) {
    await pool.query(
      `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
       VALUES ($1, $2, 100, 'EUR', $3, 0)`,
      [id, i % 2 ? 'bank' : 'ledger', m],
    );
  }
  await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [id]);
  return id;
}

const setJobs = (pool: Pool, runId: string, st: string, limit?: number) =>
  pool.query(
    `UPDATE jobs SET status = $2 WHERE id IN (SELECT id FROM jobs WHERE run_id = $1 ORDER BY id ${
      limit ? `LIMIT ${limit}` : ''
    })`,
    [runId, st],
  );

describe('transitionCampaign', () => {
  for (const s of STATUSES)
    for (const e of EVENTS)
      it(`${s} --${e}-->`, () => {
        const want = VALID[`${s}:${e}`];
        if (want) expect(transitionCampaign(s, e)).toBe(want);
        else expect(() => transitionCampaign(s, e)).toThrow(InvalidTransitionError);
      });
});

describe('campaigns', () => {
  it('createCampaign stores a draft with the validated rule set; rejects invalid', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'x' });
      expect(await status(pool, id)).toBe('draft');
      const def = (
        await pool.query(
          'SELECT rs.definition FROM campaigns c JOIN rule_sets rs ON rs.id = c.rule_set_id WHERE c.id = $1',
          [id],
        )
      ).rows[0].definition;
      expect(def).toEqual(defaultRuleSet);
      await expect(
        createCampaign(pool, { name: 'bad', ruleSet: { ...defaultRuleSet, buckets: 0 } }),
      ).rejects.toThrow();
    }));

  it('markImportsDone needs all imports done with one ledger and one bank', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'x' });
      expect(await markImportsDone(pool, id)).toBe('draft');
      const imp = (side: string, st: string, sha: string) =>
        pool.query(`INSERT INTO imports (campaign_id, side, sha256, status) VALUES ($1,$2,$3,$4)`, [id, side, sha, st]);
      await imp('ledger', 'done', 'a');
      expect(await markImportsDone(pool, id)).toBe('draft');
      await imp('bank', 'running', 'b');
      expect(await markImportsDone(pool, id)).toBe('draft');
      await pool.query(`UPDATE imports SET status = 'done'`);
      expect(await markImportsDone(pool, id)).toBe('ready');
      expect(await markImportsDone(pool, id)).toBe('ready');
    }));

  it('startRun twice: second rejected', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      await startRun(pool, id);
      expect(await status(pool, id)).toBe('running');
      await expect(startRun(pool, id)).rejects.toThrow(RunAlreadyActiveError);
    }));

  it('startRun on a draft campaign throws InvalidTransitionError', () =>
    withTestDb(async (pool) => {
      const { id } = await createCampaign(pool, { name: 'x' });
      await expect(startRun(pool, id)).rejects.toThrow(InvalidTransitionError);
    }));

  it('5 concurrent startRun: exactly one wins, one set of jobs', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool, ['2025-01-15', '2025-02-10']);
      const res = await Promise.allSettled(Array.from({ length: 5 }, () => startRun(pool, id)));
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(res.filter((r) => r.status === 'rejected')).toHaveLength(4);
      expect((await pool.query('SELECT count(*)::int AS n FROM campaign_runs')).rows[0].n).toBe(1);
      // 64 pass1 + 2 pass2 + 2 pass3 + 1 finalize
      expect((await pool.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n).toBe(69);
    }));

  it('plans month jobs from the campaign transactions of both sides', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool, ['2025-01-15', '2025-02-10', '2025-02-20']);
      const { runId } = await startRun(pool, id);
      const r = await pool.query(
        `SELECT phase, params->>'month' AS month FROM jobs WHERE run_id = $1 AND kind = 'pass3' ORDER BY phase`,
        [runId],
      );
      expect(r.rows).toEqual([
        { phase: 4, month: '2025-02-01' },
        { phase: 5, month: '2025-01-01' },
      ]);
    }));

  it('rule snapshot is unchanged after the rule set is modified', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      await pool.query(
        `UPDATE rule_sets SET definition = jsonb_set(definition, '{buckets}', '8')
         WHERE id = (SELECT rule_set_id FROM campaigns WHERE id = $1)`,
        [id],
      );
      const snap = (await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1', [runId])).rows[0]
        .rule_snapshot;
      expect(snap.buckets).toBe(64);
    }));

  it('zero transactions: pass1 + finalize only, run completes', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      const kinds = (await pool.query('SELECT DISTINCT kind FROM jobs WHERE run_id = $1', [runId])).rows
        .map((r) => r.kind)
        .sort();
      expect(kinds).toEqual(['finalize', 'pass1']);
      await setJobs(pool, runId, 'done');
      expect(await refreshRunStatus(pool, runId)).toBe('completed');
      expect(await status(pool, id)).toBe('completed');
    }));

  it('refreshRunStatus: completed / partial / failed, idempotent, campaign follows', () =>
    withTestDb(async (pool) => {
      const cases: [string, number | undefined, string][] = [
        ['done', undefined, 'completed'],
        ['failed', 1, 'partial'],
        ['failed', undefined, 'failed'],
      ];
      for (const [st, limit, want] of cases) {
        const id = await readyCampaign(pool);
        const { runId } = await startRun(pool, id);
        await setJobs(pool, runId, 'done');
        await setJobs(pool, runId, st, limit);
        expect(await refreshRunStatus(pool, runId)).toBe(want);
        expect(await refreshRunStatus(pool, runId)).toBe(want);
        expect(await status(pool, id)).toBe(want);
        const run = (await pool.query('SELECT status, finished_at FROM campaign_runs WHERE id = $1', [runId]))
          .rows[0];
        expect(run.status).toBe(want);
        expect(run.finished_at).not.toBeNull();
      }
    }));

  it('a finished campaign can be relaunched after relaunch', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      await setJobs(pool, runId, 'done');
      await refreshRunStatus(pool, runId);
      await expect(startRun(pool, id)).rejects.toThrow(InvalidTransitionError);
      await pool.query(`UPDATE campaigns SET status = $2 WHERE id = $1`, [
        id,
        transitionCampaign('completed', 'relaunch'),
      ]);
      await expect(startRun(pool, id)).resolves.toBeDefined();
    }));
});
