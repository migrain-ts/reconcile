import { defaultRuleSet } from '@reconcile/core';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidTransitionError,
  CampaignNotFoundError,
  RunAlreadyActiveError,
  createCampaign,
  markImportsDone,
  refreshRunStatus,
  refreshStaleRuns,
  startRun,
  transitionCampaign,
} from './campaigns.js';
import type { CampaignEvent, CampaignStatus } from './campaigns.js';
import { claimNext } from './jobs.js';
import { relaunchCampaign } from './review.js';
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

  it('refreshRunStatus returns running and mutates nothing while jobs are queued or running', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      expect(await refreshRunStatus(pool, runId)).toBe('running');
      await setJobs(pool, runId, 'done', 3);
      await pool.query(`UPDATE jobs SET status = 'running' WHERE id = (SELECT max(id) FROM jobs WHERE run_id = $1)`, [runId]);
      expect(await refreshRunStatus(pool, runId)).toBe('running');
      expect(await status(pool, id)).toBe('running');
      const run = (await pool.query('SELECT status, finished_at FROM campaign_runs WHERE id = $1', [runId])).rows[0];
      expect(run).toEqual({ status: 'running', finished_at: null });
    }));

  it('refreshRunStatus with jobs pending does not wait for open job transactions (FK lock convoy, Task 19)', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      // An open pass transaction: inserting a match takes FOR KEY SHARE on the campaign row (FK).
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`INSERT INTO matches (campaign_id, run_id, pass, score, status, kind) VALUES ($1, $2, 3, 0.8, 'proposed', 'one_to_one')`, [id, runId]);
        // Before the fix refreshRunStatus took FOR UPDATE on that row first and waited for the commit.
        const r = await Promise.race([refreshRunStatus(pool, runId), new Promise((res) => setTimeout(() => res('blocked'), 2000))]);
        expect(r).toBe('running');
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
      // The last job still finalizes the run under the locks.
      await setJobs(pool, runId, 'done');
      expect(await refreshRunStatus(pool, runId)).toBe('completed');
    }));

  it('refreshing an old run does not touch the campaign of a newer run', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId: r1 } = await startRun(pool, id);
      await setJobs(pool, r1, 'done');
      await pool.query(`UPDATE campaign_runs SET status = 'failed' WHERE id = $1`, [r1]);
      await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [id]);
      const { runId: r2 } = await startRun(pool, id);
      expect(await refreshRunStatus(pool, r1)).toBe('failed');
      expect(await status(pool, id)).toBe('running');
      expect(r2).not.toBe(r1);
    }));

  it('concurrent refreshRunStatus: one transition, same result', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      await setJobs(pool, runId, 'done');
      await setJobs(pool, runId, 'failed', 1);
      const res = await Promise.all(Array.from({ length: 3 }, () => refreshRunStatus(pool, runId)));
      expect(res).toEqual(['partial', 'partial', 'partial']);
      expect(await status(pool, id)).toBe('partial');
    }));

  it('markImportsDone on an unknown campaign throws CampaignNotFoundError', () =>
    withTestDb(async (pool) => {
      await expect(markImportsDone(pool, '999')).rejects.toThrow(CampaignNotFoundError);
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

describe('R32: a job failed by lease expiry inside claimNext refreshes its run', () => {
  /** Makes job `jobId` a dead worker's job: running, attempts at max, lease in the past. */
  const dead = (pool: Pool, jobId: string) =>
    pool.query(
      `UPDATE jobs SET status = 'running', attempts = 3, worker_id = 'dead-0', lease_until = now() - interval '1 second' WHERE id = $1`,
      [jobId],
    );
  const runStatus = async (pool: Pool, runId: string) =>
    (await pool.query('SELECT status FROM campaign_runs WHERE id = $1', [runId])).rows[0].status;
  const jobStatus = async (pool: Pool, jobId: string) =>
    (await pool.query('SELECT status FROM jobs WHERE id = $1', [jobId])).rows[0].status;

  it('last job of the run: run and campaign leave running, a relaunch is allowed', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      await setJobs(pool, runId, 'done');
      const fin = (await pool.query(`SELECT id FROM jobs WHERE run_id = $1 AND kind = 'finalize'`, [runId])).rows[0].id;
      await dead(pool, fin);
      expect(await claimNext(pool, 'w', 60, 3)).toBeNull();
      expect(await jobStatus(pool, fin)).toBe('failed');
      expect(await runStatus(pool, runId)).toBe('partial');
      expect(await status(pool, id)).toBe('partial');
      await expect(relaunchCampaign(pool, id)).resolves.toMatchObject({ runId: expect.any(String) });
    }));

  it('other jobs of the run still queued: the run stays running', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      const first = (await pool.query(`SELECT min(id) AS id FROM jobs WHERE run_id = $1`, [runId])).rows[0].id;
      await dead(pool, first);
      expect((await claimNext(pool, 'w', 60, 3))?.kind).toBe('pass1'); // another queued pass1 job
      expect(await jobStatus(pool, first)).toBe('failed');
      expect(await runStatus(pool, runId)).toBe('running');
      expect(await status(pool, id)).toBe('running');
    }));

  it('a throw while refreshing the expired runs does not fail the claim', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      const first = (await pool.query(`SELECT min(id) AS id FROM jobs WHERE run_id = $1`, [runId])).rows[0].id;
      await dead(pool, first);
      // The SELECT on campaign_runs after the expiry UPDATE committed fails (e.g. connection reset).
      const flaky = new Proxy(pool, {
        get(target, prop, receiver) {
          if (prop !== 'query') return Reflect.get(target, prop, receiver);
          return (sql: unknown, ...rest: unknown[]) =>
            typeof sql === 'string' && sql.includes('FROM campaign_runs')
              ? Promise.reject(new Error('connection reset'))
              : (target.query as (...a: unknown[]) => unknown).call(target, sql, ...rest);
        },
      });
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await claimNext(flaky, 'w', 60, 3))?.kind).toBe('pass1');
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(await jobStatus(pool, first)).toBe('failed');
    }));
});

describe('I1: a run left running with no pending job is healed by refreshStaleRuns', () => {
  const runStatus = async (pool: Pool, runId: string) =>
    (await pool.query('SELECT status FROM campaign_runs WHERE id = $1', [runId])).rows[0].status;

  it('last job done but never refreshed (worker killed after complete): the sweep finalizes run and campaign', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      await setJobs(pool, runId, 'done'); // committed, refreshRunStatus never called: the crash window
      expect(await runStatus(pool, runId)).toBe('running');
      expect(await refreshStaleRuns(pool)).toEqual([runId]);
      expect(await runStatus(pool, runId)).toBe('completed');
      expect(await status(pool, id)).toBe('completed');
      expect(await refreshStaleRuns(pool)).toEqual([]); // nothing left to heal
    }));

  it('a run with pending jobs is left alone', () =>
    withTestDb(async (pool) => {
      const id = await readyCampaign(pool);
      const { runId } = await startRun(pool, id);
      expect(await refreshStaleRuns(pool)).toEqual([]);
      expect(await runStatus(pool, runId)).toBe('running');
      expect(await status(pool, id)).toBe('running');
    }));
});
