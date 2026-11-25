import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { defaultRuleSet } from '@reconcile/core';
import { createLogger, createMetrics, type Metrics } from '@reconcile/core/observability';
import * as db from '@reconcile/db';
import { enqueue, type Job, type JobKind } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { presets, registerImport } from '@reconcile/ingest';
import { handlers } from './handlers/index.js';
import { startMetricsServer } from './metricsServer.js';
import { createLagTracker, runWorker, type Handler } from './runtime.js';

const silent = { info() {}, warn() {}, error() {} };
const base = { leaseSeconds: 30, maxAttempts: 3, pollMs: 10, logger: silent };

async function until(cond: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met');
}

async function setupRun(pool: Pool): Promise<{ campaignId: string; runId: string }> {
  const c = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  const r = await pool.query(
    `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot) VALUES ($1, 'running', $2) RETURNING id`,
    [c.rows[0].id, JSON.stringify(defaultRuleSet)],
  );
  return { campaignId: c.rows[0].id, runId: r.rows[0].id };
}

async function addJob(pool: Pool, runId: string | null, campaignId: string, kind: JobKind, phase = 0): Promise<string> {
  await enqueue(pool, [{ runId, campaignId, kind, phase, params: {} }]);
  const { rows } = await pool.query('SELECT max(id) AS id FROM jobs');
  return rows[0].id;
}

async function jobStatus(pool: Pool, id: string): Promise<string> {
  return (await pool.query('SELECT status FROM jobs WHERE id = $1', [id])).rows[0].status;
}

/** Value of one sample line `name{labels} value` of the exposition, or undefined. */
function sample(text: string, line: string): number | undefined {
  const l = text.split('\n').find((x) => x.startsWith(`${line} `));
  return l === undefined ? undefined : Number(l.slice(line.length + 1));
}

function tracing() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  return { exporter, tracer: provider.getTracer('test') };
}

function logSink() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split('\n').filter(Boolean)) lines.push(JSON.parse(l));
      cb();
    },
  });
  return { lines, logger: createLogger({ destination: stream }) };
}

describe('worker observability', () => {
  it('a pass1 job through the runtime: /metrics counts it done, its log lines carry runId/jobId/kind, one span', () =>
    withTestDb(async (pool) => {
      const metrics = createMetrics();
      const server = await startMetricsServer(metrics.registry, { host: '127.0.0.1', port: 0 });
      const { lines, logger } = logSink();
      const { exporter, tracer } = tracing();
      try {
        const { campaignId, runId } = await setupRun(pool);
        const jobId = await addJob(pool, runId, campaignId, 'pass1');
        const handler: Handler = async (ctx) => ctx.logger.info({ step: 1 }, 'working');
        const ac = new AbortController();
        const p = runWorker({ ...base, pool, handlers: { pass1: handler }, concurrency: 1, signal: ac.signal, logger, metrics, tracer });
        await until(async () => (await jobStatus(pool, jobId)) === 'done');
        ac.abort();
        await p;

        const res = await fetch(`http://127.0.0.1:${server.port}/metrics`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/text\/plain/);
        const text = await res.text();
        expect(text).toContain('reconcile_jobs_total{kind="pass1",status="done"} 1');
        expect(sample(text, 'reconcile_pass_duration_seconds_count{pass="pass1"}')).toBe(1);
        expect(sample(text, 'process_resident_memory_bytes')).toBeGreaterThan(0);
        expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);

        const line = lines.find((l) => l.msg === 'working');
        expect(line).toMatchObject({ runId, jobId, kind: 'pass1', step: 1, level: 30 });

        const spans = exporter.getFinishedSpans();
        expect(spans).toHaveLength(1);
        expect(spans[0]!.name).toBe('job pass1');
        expect(spans[0]!.attributes).toEqual({ 'job.id': jobId, 'run.id': runId, 'job.kind': 'pass1', 'job.attempt': 1 });
        expect(spans[0]!.status.code).not.toBe(SpanStatusCode.ERROR);

        // No label value is an id (runId/jobId/campaignId), only bounded label names on reconcile_*.
        const labels = text.replace(/le="[^"]*"/g, ''); // histogram bucket bounds are numbers too
        for (const id of [runId, jobId, campaignId]) expect(labels).not.toMatch(new RegExp(`="${id}"`));
        for (const m of text.matchAll(/^reconcile_\w+\{([^}]*)\}/gm)) {
          for (const pair of m[1]!.split(',')) expect(['kind', 'status', 'pass', 'method', 'route', 'le']).toContain(pair.split('=')[0]);
        }
      } finally {
        await server.close();
      }
    }));

  it('a failing job: retried then failed counters, error spans', () =>
    withTestDb(async (pool) => {
      const metrics = createMetrics();
      const { exporter, tracer } = tracing();
      const jobId = await addJob(pool, null, '1', 'pass2');
      const ac = new AbortController();
      const handler: Handler = async () => {
        throw new Error('boom');
      };
      const p = runWorker({ ...base, maxAttempts: 2, pool, handlers: { pass2: handler }, concurrency: 1, signal: ac.signal, metrics, tracer });
      await until(async () => (await jobStatus(pool, jobId)) === 'failed');
      ac.abort();
      await p;
      const text = await metrics.registry.metrics();
      expect(text).toContain('reconcile_jobs_total{kind="pass2",status="retried"} 1');
      expect(text).toContain('reconcile_jobs_total{kind="pass2",status="failed"} 1');
      expect(text).not.toContain('status="done"');
      expect(sample(text, 'reconcile_pass_duration_seconds_count{pass="pass2"}')).toBeUndefined();
      const spans = exporter.getFinishedSpans();
      expect(spans.map((s) => [s.name, s.status.code, s.status.message, s.attributes['job.attempt']])).toEqual([
        ['job pass2', SpanStatusCode.ERROR, 'boom', 1],
        ['job pass2', SpanStatusCode.ERROR, 'boom', 2],
      ]);
    }));

  it('a lost lease is counted once per job', () =>
    withTestDb(async (pool) => {
      const metrics = createMetrics();
      const jobId = await addJob(pool, null, '1', 'import');
      const ac = new AbortController();
      const queue = { ...db, heartbeat: async () => false };
      const handler: Handler = () => new Promise((r) => setTimeout(r, 400));
      const p = runWorker({ ...base, leaseSeconds: 0.3, pool, handlers: { import: handler }, concurrency: 1, signal: ac.signal, metrics, queue });
      await until(async () => (await jobStatus(pool, jobId)) === 'done');
      ac.abort();
      await p;
      const text = await metrics.registry.metrics();
      expect(text).toContain('reconcile_jobs_total{kind="import",status="lease_lost"} 1');
    }));

  it('the real pass handlers count the transactions they resolve', () =>
    withTestDb(async (pool) => {
      const metrics = createMetrics();
      const { campaignId, runId } = await setupRun(pool);
      const tx = (side: string, amount: number, date: string, ref: string, cp = 'acme sarl', label = 'vir acme') =>
        pool.query(
          `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, counterparty_norm, label_norm, bucket)
           VALUES ($1, $2, $3, 'EUR', $4, $5, $6, $7, 0)`,
          [campaignId, side, amount, date, ref, cp, label],
        );
      // pass 1: two exact pairs; pass 2: one pair within tolerance; pass 3: one fuzzy pair without reference.
      await tx('ledger', 1000, '2025-02-10', 'P1');
      await tx('bank', 1000, '2025-02-10', 'P1');
      await tx('ledger', 2000, '2025-02-11', 'P2');
      await tx('bank', 2000, '2025-02-11', 'P2');
      await tx('ledger', 5000, '2025-02-12', 'T1');
      await tx('bank', 5050, '2025-02-12', 'T1');
      await tx('ledger', 777, '2025-02-20', '', 'globex', 'prlv globex 99');
      await tx('bank', 777, '2025-02-21', '', 'globex', 'prlv globex 99');
      await tx('ledger', 99999, '2025-02-05', 'O1', 'zz', 'zz'); // orphan
      const ctx = { pool, workerId: 'w', logger: silent, metrics };
      const job = (id: string, kind: JobKind, params: unknown): Job => ({ id, runId, campaignId, kind, phase: 0, params, attempts: 1 });
      await handlers.pass1!(ctx, job('1001', 'pass1', { bucket: 0 }));
      await handlers.pass2!(ctx, job('2001', 'pass2', { month: '2025-02-01' }));
      await handlers.pass3!(ctx, job('4001', 'pass3', { month: '2025-02-01' }));
      await handlers.finalize!(ctx, job('6001', 'finalize', {}));
      const text = await metrics.registry.metrics();
      expect(sample(text, 'reconcile_pass_rows_resolved_total{pass="pass1"}')).toBe(4);
      expect(sample(text, 'reconcile_pass_rows_resolved_total{pass="pass2"}')).toBe(2);
      expect(sample(text, 'reconcile_pass_rows_resolved_total{pass="pass3"}')).toBe(2);
      expect(sample(text, 'reconcile_pass_rows_resolved_total{pass="finalize"}')).toBe(1);
    }));

  it('the import handler counts the rows it commits', () =>
    withTestDb(async (pool) => {
      const metrics: Metrics = createMetrics();
      const dir = await mkdtemp(join(tmpdir(), 'import-metrics-'));
      try {
        const file = join(dir, 'f.csv');
        await writeFile(
          file,
          'id,amount,currency,date,reference,counterparty,label\nA1,10.50,EUR,01/02/2025,r,c,l\nA2,oops,EUR,01/02/2025,r,c,l\nA3,3.00,EUR,01/03/2025,r,c,l\nA4,4.00,EUR,01/04/2025,r,c,l\n',
        );
        const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ('us', $1) RETURNING id`, [JSON.stringify(presets.csvUs)]);
        const camp = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
        const { importId } = await registerImport(pool, { campaignId: camp.rows[0].id, side: 'bank', filePath: file, sourceProfileId: sp.rows[0].id });
        const job: Job = { id: '1', runId: null, campaignId: camp.rows[0].id, kind: 'import', phase: 0, params: { importId }, attempts: 1 };
        process.env.IMPORT_BATCH_SIZE = '2';
        try {
          await handlers.import!({ pool, workerId: 'w', logger: silent, metrics }, job);
        } finally {
          delete process.env.IMPORT_BATCH_SIZE;
        }
        const n = await pool.query('SELECT count(*)::int AS n FROM transactions');
        expect(n.rows[0].n).toBe(3);
        expect(sample(await metrics.registry.metrics(), 'reconcile_import_rows_total')).toBe(3);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }));

  it('lag tracker: age since first seen claimable, pruned when no longer claimable, 0 when none', () => {
    const track = createLagTracker();
    expect(track([], 1000)).toBe(0);
    expect(track(['a'], 1000)).toBe(0); // first sample: just seen
    expect(track(['a', 'b'], 3000)).toBe(2); // a seen 2 s ago
    expect(track(['b'], 4000)).toBe(1); // a claimed: pruned, b seen at 3000
    expect(track(['a'], 5000)).toBe(0); // a again: a new first-seen time
    expect(track([], 6000)).toBe(0);
  });

  it('queue lag through the sampler: blocked jobs ignored until the barrier lifts, then counted from that moment', () =>
    withTestDb(async (pool) => {
      const metrics = createMetrics();
      const lag = async () => sample(await metrics.registry.metrics(), 'reconcile_job_queue_lag_seconds') ?? -1;
      const ac = new AbortController();
      // concurrency 0: only the lag sampler runs, nothing is claimed.
      const p = runWorker({ ...base, pool, handlers: {}, concurrency: 0, signal: ac.signal, metrics, lagSampleMs: 10 });
      try {
        await until(async () => (await lag()) === 0); // empty queue
        const { campaignId, runId } = await setupRun(pool);
        // Behind a phase barrier (a phase-0 job of the same run still running): not claimable, not counted.
        const first = await addJob(pool, runId, campaignId, 'import', 0);
        await pool.query(`UPDATE jobs SET status = 'running'`);
        const blocked = await addJob(pool, runId, campaignId, 'pass1', 1);
        await pool.query(`UPDATE jobs SET created_at = now() - interval '1 hour' WHERE id = $1`, [blocked]);
        await new Promise((r) => setTimeout(r, 100));
        expect(await lag()).toBe(0);
        // Barrier lifts: the job counts from now, not from its run's created_at (1 h ago).
        await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [first]);
        await until(async () => (await lag()) > 0.05);
        expect(await lag()).toBeLessThan(5);
        // Claimed (no longer queued): pruned, back to 0.
        await pool.query(`UPDATE jobs SET status = 'running' WHERE id = $1`, [blocked]);
        await until(async () => (await lag()) === 0);
      } finally {
        ac.abort();
        await p;
      }
    }));
});
