import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import * as db from '@reconcile/db';
import { claimNext, enqueue, type JobKind } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { runWorker, type Handler } from './runtime.js';

const base = { leaseSeconds: 30, maxAttempts: 3, pollMs: 10 };

async function addJobs(pool: Pool, n: number, kind: JobKind = 'import'): Promise<void> {
  await enqueue(
    pool,
    Array.from({ length: n }, () => ({ runId: null, campaignId: '1', kind, phase: 0, params: {} })),
  );
}

async function statuses(pool: Pool): Promise<{ status: string; error: string | null; attempts: number }[]> {
  const { rows } = await pool.query('SELECT status, error, attempts FROM jobs ORDER BY id');
  return rows;
}

async function until(cond: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met');
}

describe('runWorker', () => {
  it('handler throwing: requeued then failed at maxAttempts', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 1);
      const ac = new AbortController();
      const handler: Handler = async () => {
        throw new Error('boom');
      };
      const p = runWorker({ ...base, pool, handlers: { import: handler }, concurrency: 1, signal: ac.signal });
      await until(async () => (await statuses(pool))[0]?.status === 'failed');
      ac.abort();
      await p;
      const [j] = await statuses(pool);
      expect(j).toMatchObject({ status: 'failed', error: 'boom', attempts: 3 });
    }));

  it('abort during a running job: job done, runWorker resolves, no new claim', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 1);
      const ac = new AbortController();
      let started!: () => void;
      const startedP = new Promise<void>((r) => (started = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const handler: Handler = async () => {
        started();
        await gate;
      };
      const p = runWorker({ ...base, pool, handlers: { import: handler }, concurrency: 1, signal: ac.signal });
      await startedP;
      ac.abort();
      await addJobs(pool, 1);
      release();
      await p;
      const s = await statuses(pool);
      expect(s.map((x) => x.status)).toEqual(['done', 'queued']);
    }));

  it('never exceeds the concurrency and reaches it', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 10);
      const ac = new AbortController();
      let running = 0;
      let max = 0;
      let done = 0;
      const ids = new Set<string>();
      const handler: Handler = async (ctx) => {
        ids.add(ctx.workerId);
        running++;
        max = Math.max(max, running);
        await new Promise((r) => setTimeout(r, 40));
        running--;
        done++;
      };
      const p = runWorker({ ...base, pool, handlers: { import: handler }, concurrency: 3, signal: ac.signal });
      await until(() => done === 10);
      ac.abort();
      await p;
      expect(max).toBe(3);
      expect(ids.size).toBeGreaterThan(1);
      for (const id of ids) expect(id).toMatch(new RegExp(`^${hostname()}-${process.pid}-[0-9a-f]{8}-[0-2]$`));
    }));

  it('two runtimes of the same process get distinct worker ids (no pid-only ownership)', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 6);
      const seen = new Set<string>();
      const handler: Handler = async (ctx) => {
        seen.add(ctx.workerId);
        await new Promise((r) => setTimeout(r, 30));
      };
      const a = new AbortController();
      const b = new AbortController();
      const pa = runWorker({ ...base, pool, handlers: { import: handler }, concurrency: 1, signal: a.signal });
      const pb = runWorker({ ...base, pool, handlers: { import: handler }, concurrency: 1, signal: b.signal });
      await until(async () => (await statuses(pool)).every((s) => s.status === 'done'));
      a.abort();
      b.abort();
      await Promise.all([pa, pb]);
      const slot0 = [...seen].filter((id) => id.endsWith('-0'));
      expect(slot0).toHaveLength(2); // same pid, same slot, two ids
    }));

  it('stale-run sweep: a run whose last job ended without a refresh is finalized by an idle worker', () =>
    withTestDb(async (pool) => {
      const c = (await pool.query(`INSERT INTO campaigns (name, status) VALUES ('c', 'running') RETURNING id`)).rows[0].id;
      const r = (await pool.query(`INSERT INTO campaign_runs (campaign_id, status) VALUES ($1, 'running') RETURNING id`, [c])).rows[0].id;
      await pool.query(`INSERT INTO jobs (run_id, campaign_id, kind, phase, status, attempts) VALUES ($1, $2, 'finalize', 6, 'done', 1)`, [r, c]);
      const ac = new AbortController();
      const p = runWorker({ ...base, pool, handlers: {}, concurrency: 1, sweepMs: 20, signal: ac.signal });
      await until(async () => (await pool.query('SELECT status FROM campaigns WHERE id = $1', [c])).rows[0].status === 'completed');
      ac.abort();
      await p;
      expect((await pool.query('SELECT status FROM campaign_runs WHERE id = $1', [r])).rows[0].status).toBe('completed');
    }));

  it('missing handler: job failed with message', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 1, 'pass1');
      const ac = new AbortController();
      const p = runWorker({ ...base, pool, handlers: {}, concurrency: 1, maxAttempts: 1, signal: ac.signal });
      await until(async () => (await statuses(pool))[0]?.status === 'failed');
      ac.abort();
      await p;
      expect((await statuses(pool))[0]?.error).toBe('no handler for kind pass1');
    }));

  it('heartbeat keeps the lease of a long handler', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 1);
      const ac = new AbortController();
      let started!: () => void;
      const startedP = new Promise<void>((r) => (started = r));
      const handler: Handler = async () => {
        started();
        await new Promise((r) => setTimeout(r, 3500));
      };
      const p = runWorker({
        ...base,
        pool,
        handlers: { import: handler },
        concurrency: 1,
        leaseSeconds: 1.5,
        signal: ac.signal,
      });
      await startedP;
      await new Promise((r) => setTimeout(r, 2500)); // past the initial lease
      expect(await claimNext(pool, 'other-worker', 1.5, 3)).toBeNull();
      ac.abort();
      await p;
      expect((await statuses(pool))[0]).toMatchObject({ status: 'done', attempts: 1 });
    }));

  it('complete() error after a successful handler: no fail call, loop keeps running', () =>
    withTestDb(async (pool) => {
      await addJobs(pool, 2);
      const ac = new AbortController();
      let failCalls = 0;
      let completeCalls = 0;
      const errors: string[] = [];
      const queue = {
        ...db,
        complete: async (...a: Parameters<typeof db.complete>) => {
          if (completeCalls++ === 0) throw new Error('db down');
          return db.complete(...a);
        },
        fail: async (...a: Parameters<typeof db.fail>) => {
          failCalls++;
          return db.fail(...a);
        },
      };
      const logger = { info() {}, warn() {}, error: (_o: object, m?: string) => void errors.push(m ?? '') };
      const handler: Handler = async () => {};
      const p = runWorker({
        ...base,
        pool,
        handlers: { import: handler },
        concurrency: 1,
        signal: ac.signal,
        queue,
        logger,
      });
      await until(async () => (await statuses(pool)).some((s) => s.status === 'done'));
      ac.abort();
      await p;
      expect(failCalls).toBe(0);
      expect(errors.length).toBeGreaterThan(0);
      expect((await statuses(pool)).map((s) => s.status)).toEqual(['running', 'done']);
    }));
});
