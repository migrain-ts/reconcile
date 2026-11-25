import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { CLAIMABLE_IDS_SQL, claimableQueuedJobIds, claimNext, complete, enqueue, fail, heartbeat } from './jobs.js';
import type { NewJob } from './jobs.js';
import { withTestDb } from './testing.js';

const job = (over: Partial<NewJob> = {}): NewJob => ({
  runId: '1',
  campaignId: '1',
  kind: 'pass1',
  phase: 1,
  params: { a: 1 },
  ...over,
});

const row = async (pool: Pool, id: string) =>
  (await pool.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0];
const expire = (pool: Pool, id: string) =>
  pool.query(`UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1`, [id]);

describe('jobs queue', () => {
  it('8 concurrent claimers claim each of 100 jobs exactly once', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, Array.from({ length: 100 }, () => job({ runId: null, kind: 'import', phase: 0 })));
      const claimed: string[] = [];
      await Promise.all(
        Array.from({ length: 8 }, async (_, w) => {
          for (;;) {
            const j = await claimNext(pool, `w${w}`, 60, 3);
            if (!j) return;
            claimed.push(j.id);
          }
        }),
      );
      expect(claimed).toHaveLength(100);
      expect(new Set(claimed).size).toBe(100);
    }));

  it('returns camelCased job with string ids and parsed params', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const j = await claimNext(pool, 'w', 60, 3);
      expect(j).toMatchObject({ runId: '1', campaignId: '1', kind: 'pass1', phase: 1, params: { a: 1 }, attempts: 1 });
      expect(typeof j?.id).toBe('string');
      expect(await claimNext(pool, 'w', 60, 3)).toBeNull();
    }));

  it('reclaims an expired lease with attempts === 2', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const a = await claimNext(pool, 'w1', 60, 3);
      expect(await claimNext(pool, 'w2', 60, 3)).toBeNull();
      await expire(pool, a!.id);
      const b = await claimNext(pool, 'w2', 60, 3);
      expect(b?.id).toBe(a!.id);
      expect(b?.attempts).toBe(2);
      expect((await row(pool, b!.id)).worker_id).toBe('w2');
    }));

  it('expired lease at maxAttempts -> failed, not returned', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const a = await claimNext(pool, 'w1', 60, 1);
      await expire(pool, a!.id);
      expect(await claimNext(pool, 'w2', 60, 1)).toBeNull();
      const r = await row(pool, a!.id);
      expect(r.status).toBe('failed');
      expect(r.error).toBe('lease expired after max attempts');
    }));

  it('import job expired at maxAttempts -> its import is failed too (retry/delete possible); a done import is kept', () =>
    withTestDb(async (pool) => {
      const c = (await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`)).rows[0].id;
      const imp = async (status: string) =>
        (await pool.query(`INSERT INTO imports (campaign_id, side, sha256, status) VALUES ($1, 'ledger', $2, $3) RETURNING id`, [
          c,
          status,
          status,
        ])).rows[0].id as string;
      const crashed = await imp('running');
      const done = await imp('done');
      await enqueue(pool, [crashed, done].map((importId) => job({ runId: null, campaignId: c, kind: 'import', phase: 0, params: { importId } })));
      await pool.query(`UPDATE jobs SET status = 'running', attempts = 3, worker_id = 'dead', lease_until = now() - interval '1 second'`);
      expect(await claimNext(pool, 'w', 60, 3)).toBeNull();
      const st = async (id: string) => (await pool.query('SELECT status FROM imports WHERE id = $1', [id])).rows[0].status;
      expect(await st(crashed)).toBe('failed');
      expect(await st(done)).toBe('done');
    }));

  it('phase barrier: phase 2 waits for phase 1 queued/running; done or failed lifts it', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job({ phase: 2, kind: 'pass2' }), job({ phase: 1 })]);
      const p1 = await claimNext(pool, 'w1', 60, 3);
      expect(p1?.phase).toBe(1);
      expect(await claimNext(pool, 'w2', 60, 3)).toBeNull(); // p1 running
      await complete(pool, p1!.id, 'w1');
      const p2 = await claimNext(pool, 'w2', 60, 3);
      expect(p2?.phase).toBe(2);

      await enqueue(pool, [job({ runId: '2', phase: 2, kind: 'pass2' }), job({ runId: '2', phase: 1 })]);
      expect(await claimNext(pool, 'w1', 60, 1)).toMatchObject({ runId: '2', phase: 1 });
      expect(await claimNext(pool, 'w2', 60, 1)).toBeNull(); // run 2 phase 1 running
      const r = (await pool.query(`SELECT id FROM jobs WHERE run_id = 2 AND phase = 1`)).rows[0];
      await fail(pool, r.id, 'w1', 'boom', 1); // -> failed (terminal)
      expect(await claimNext(pool, 'w2', 60, 1)).toMatchObject({ runId: '2', phase: 2 });
    }));

  it('barrier is per run: other runs are not blocked', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job({ runId: '1', phase: 1 }), job({ runId: '2', phase: 2, kind: 'pass2' })]);
      expect(await claimNext(pool, 'w', 60, 3)).toMatchObject({ runId: '1', phase: 1 });
      expect(await claimNext(pool, 'w', 60, 3)).toMatchObject({ runId: '2', phase: 2 });
    }));

  it('import job (run_id null) is claimable regardless of other runs barriers', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job({ phase: 1 }), job({ phase: 2, kind: 'pass2' })]);
      await claimNext(pool, 'w1', 60, 3); // phase 1 running
      await enqueue(pool, [job({ runId: null, kind: 'import', phase: 5 })]);
      expect(await claimNext(pool, 'w2', 60, 3)).toMatchObject({ runId: null, kind: 'import' });
    }));

  it('heartbeat: owner extends, non-owner gets false', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const j = await claimNext(pool, 'w1', 60, 3);
      expect(await heartbeat(pool, j!.id, 'w2', 60)).toBe(false);
      expect(await heartbeat(pool, j!.id, 'w1', 60)).toBe(true);
      await expire(pool, j!.id);
      expect(await heartbeat(pool, j!.id, 'w1', 60)).toBe(false);
    }));

  it('complete by non-owner is a no-op; owner completes', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const j = await claimNext(pool, 'w1', 60, 3);
      await complete(pool, j!.id, 'w2');
      expect((await row(pool, j!.id)).status).toBe('running');
      await complete(pool, j!.id, 'w1');
      expect((await row(pool, j!.id)).status).toBe('done');
    }));

  it('old owner is a no-op after another worker reclaimed the job', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const a = await claimNext(pool, 'w1', 60, 3);
      await expire(pool, a!.id);
      const b = await claimNext(pool, 'w2', 60, 3);
      const before = await row(pool, b!.id);
      expect(await heartbeat(pool, a!.id, 'w1', 60)).toBe(false);
      await complete(pool, a!.id, 'w1');
      await fail(pool, a!.id, 'w1', 'late', 3);
      expect(await row(pool, b!.id)).toEqual(before);
    }));

  it('a phase-1 job reaped to failed lifts the phase-2 barrier', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job({ phase: 1 }), job({ phase: 2, kind: 'pass2' })]);
      const p1 = await claimNext(pool, 'w1', 60, 1);
      expect(await claimNext(pool, 'w2', 60, 1)).toBeNull();
      await expire(pool, p1!.id);
      expect(await claimNext(pool, 'w2', 60, 1)).toMatchObject({ phase: 2 });
      expect((await row(pool, p1!.id)).status).toBe('failed');
    }));

  it('forged running+expired job at maxAttempts is never claimed', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const a = await claimNext(pool, 'w1', 60, 2);
      await pool.query(
        `UPDATE jobs SET attempts = 2, lease_until = now() - interval '1 second' WHERE id = $1`,
        [a!.id],
      );
      expect(await claimNext(pool, 'w2', 60, 2)).toBeNull();
      expect(await row(pool, a!.id)).toMatchObject({ status: 'failed', attempts: 2 });
    }));

  it('fail requeues until maxAttempts then fails', () =>
    withTestDb(async (pool) => {
      await enqueue(pool, [job()]);
      const a = await claimNext(pool, 'w1', 60, 2);
      await fail(pool, a!.id, 'w2', 'nope', 2); // non-owner: no-op
      expect((await row(pool, a!.id)).status).toBe('running');
      await fail(pool, a!.id, 'w1', 'e1', 2);
      let r = await row(pool, a!.id);
      expect(r).toMatchObject({ status: 'queued', error: 'e1', lease_until: null, worker_id: null });
      const b = await claimNext(pool, 'w1', 60, 2);
      expect(b?.attempts).toBe(2);
      await fail(pool, b!.id, 'w1', 'e2', 2);
      r = await row(pool, a!.id);
      expect(r).toMatchObject({ status: 'failed', error: 'e2' });
    }));

  it('claimable queued ids: barrier respected, claim order, limit, index-served among many finished jobs', () =>
    withTestDb(async (pool) => {
      expect(await claimableQueuedJobIds(pool)).toEqual([]);
      // 20k finished jobs of 400 runs; 40 runs with a queued phase-1 and a queued phase-4 job.
      await pool.query(
        `INSERT INTO jobs (run_id, campaign_id, kind, phase, status)
         SELECT g % 400, 1, 'pass1', 1, 'done' FROM generate_series(1, 20000) g`,
      );
      await enqueue(pool, Array.from({ length: 40 }, (_, i) => job({ runId: String(1000 + i), phase: 1 })));
      await enqueue(pool, Array.from({ length: 40 }, (_, i) => job({ runId: String(1000 + i), phase: 4, kind: 'pass3' })));
      await enqueue(pool, [job({ runId: null, kind: 'import', phase: 0 })]);
      await pool.query('ANALYZE jobs');
      const { rows } = await pool.query(`SELECT id FROM jobs WHERE status = 'queued' AND phase < 4 ORDER BY phase, id`);
      expect(rows).toHaveLength(41);
      expect(await claimableQueuedJobIds(pool)).toEqual(rows.map((r) => r.id)); // phase-4 jobs blocked
      expect(await claimableQueuedJobIds(pool, 5)).toEqual(rows.slice(0, 5).map((r) => r.id));
      const plan = (await pool.query(`EXPLAIN ${CLAIMABLE_IDS_SQL}`, [1000])).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/Index Scan using jobs_claim_idx on jobs j/);
      expect(plan).toMatch(/Index Scan using jobs_run_idx on jobs b/);
      expect(plan).not.toMatch(/Seq Scan|Sort/);
    }));
});
