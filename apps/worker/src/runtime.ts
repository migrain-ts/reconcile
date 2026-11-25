import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Pool } from 'pg';
import { trace, type Tracer } from '@opentelemetry/api';
import { createLogger, withJobSpan, type Metrics } from '@reconcile/core/observability';
import * as realQueue from '@reconcile/db';
import type { Job, JobKind } from '@reconcile/db';
import { testHookMs } from './passes/sql.js';

/** Queue operations; injectable for tests. */
export type Queue = Pick<typeof realQueue, 'claimNext' | 'heartbeat' | 'complete' | 'fail' | 'claimableQueuedJobIds'>;

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
  /** pino-style child logger; when present, each job logs through child({ runId, jobId, kind }). */
  child?(bindings: object): Logger;
}

export interface JobContext {
  pool: Pool;
  /** Per job: a child logger carrying runId, jobId, kind (when the logger supports child). */
  logger: Logger;
  workerId: string;
  /** Present when the worker exports metrics; handlers count rows with it. */
  metrics?: Metrics;
}

export type Handler = (ctx: JobContext, job: Job) => Promise<void>;

export interface RunWorkerOptions {
  pool: Pool;
  handlers: Partial<Record<JobKind, Handler>>;
  concurrency: number;
  leaseSeconds: number;
  maxAttempts: number;
  pollMs: number;
  signal: AbortSignal;
  /** Defaults to a pino JSON logger on stdout (createLogger). */
  logger?: Logger;
  /** Defaults to the real db queue. */
  queue?: Queue;
  /** Job counters, pass durations and the queue lag sampler; none when absent. */
  metrics?: Metrics;
  /** Queue lag sampling period (default 5000 ms). */
  lagSampleMs?: number;
  /** Stale-run sweep period (default 30000 ms): see refreshStaleRuns. */
  sweepMs?: number;
  /** Defaults to the global @opentelemetry/api tracer (a no-op unless initTracing started the SDK). */
  tracer?: Tracer;
}

const PASS_KINDS = new Set<JobKind>(['pass1', 'pass2', 'pass3', 'finalize']);

/** Sleeps ms, resolving early on abort. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

async function execute(opts: RunWorkerOptions, ctx: JobContext, job: Job): Promise<void> {
  const { pool, leaseSeconds, maxAttempts, metrics } = opts;
  const { heartbeat, complete, fail } = opts.queue ?? realQueue;
  const handler = opts.handlers[job.kind];
  const tracer = opts.tracer ?? trace.getTracer('reconcile-worker');
  // reconcile_jobs_total is counted per execution, from this worker's view: done/retried/failed are
  // counted even when complete()/fail() was a no-op in the DB because the lease had been lost.
  const count = (status: 'done' | 'retried' | 'failed' | 'lease_lost'): void => metrics?.jobs.inc({ kind: job.kind, status });
  let leaseLost = false;
  const timer = setInterval(() => {
    heartbeat(pool, job.id, ctx.workerId, leaseSeconds)
      .then((ok) => {
        if (ok || leaseLost) return;
        leaseLost = true;
        count('lease_lost');
        ctx.logger.warn({ workerId: ctx.workerId }, 'lease lost');
      })
      .catch((e) => ctx.logger.error({ err: String(e) }, 'heartbeat failed'));
  }, (leaseSeconds / 3) * 1000);
  try {
    let handled = false;
    const t0 = performance.now();
    try {
      await withJobSpan(tracer, job, async () => {
        if (!handler) throw new Error(`no handler for kind ${job.kind}`);
        await handler(ctx, job);
      });
      handled = true;
    } catch (e) {
      ctx.logger.error({ err: String(e) }, 'job failed');
      await fail(pool, job.id, ctx.workerId, e instanceof Error ? e.message : String(e), maxAttempts);
      count(job.attempts >= maxAttempts ? 'failed' : 'retried');
    }
    if (handled) {
      // Test-only (chaos test): the handler committed, complete() not yet called: the at-least-once
      // replay window. Off unless RECONCILE_TEST_HOOKS=1, NODE_ENV=test and the delay are set.
      const postCommit = testHookMs('RECONCILE_TEST_POST_COMMIT_DELAY_MS');
      if (postCommit > 0) await new Promise((r) => setTimeout(r, postCommit));
      if (PASS_KINDS.has(job.kind)) metrics?.passDuration.observe({ pass: job.kind }, (performance.now() - t0) / 1000);
      try {
        await complete(pool, job.id, ctx.workerId);
        count('done');
      } catch (e) {
        // Handler succeeded: leave the job to lease expiry (at-least-once), never fail it.
        ctx.logger.error({ err: String(e) }, 'complete failed');
      }
    }
  } finally {
    clearInterval(timer);
  }
}

/**
 * After a job of a run ended (complete or fail): refreshRunStatus finalizes the run (and campaign)
 * once all its jobs are terminal, a no-op ('running') before. Done here, not in the finalize
 * handler, since a running job (finalize itself) keeps the run pending. Best effort: logged.
 */
async function refreshRun(pool: Pool, ctx: JobContext, job: Job): Promise<void> {
  if (!job.runId) return;
  try {
    await realQueue.refreshRunStatus(pool, job.runId);
  } catch (e) {
    ctx.logger.error({ err: String(e) }, 'run status refresh failed');
  }
}

async function slotLoop(opts: RunWorkerOptions, slot: number, runtimeId: string): Promise<void> {
  const { pool, signal, pollMs, leaseSeconds, maxAttempts } = opts;
  const logger = opts.logger!;
  const slotCtx: JobContext = { pool, logger, workerId: `${runtimeId}-${slot}`, metrics: opts.metrics };
  while (!signal.aborted) {
    try {
      const job = await (opts.queue ?? realQueue).claimNext(pool, slotCtx.workerId, leaseSeconds, maxAttempts);
      if (!job) {
        await sleep(pollMs, signal);
        continue;
      }
      const jobLogger = logger.child ? logger.child({ runId: job.runId, jobId: job.id, kind: job.kind }) : logger;
      const ctx: JobContext = { ...slotCtx, logger: jobLogger };
      await execute(opts, ctx, job);
      await refreshRun(pool, ctx, job);
    } catch (e) {
      logger.error({ workerId: slotCtx.workerId, err: String(e) }, 'worker loop error');
      await sleep(pollMs, signal);
    }
  }
}

/**
 * Queue lag tracker: remembers when each job id was first seen claimable; returns the age in seconds
 * of the oldest currently claimable one (0 when none) and forgets ids no longer claimable. Jobs carry
 * no "became claimable" time (all jobs of a run share the run's created_at), hence this memory.
 */
export function createLagTracker(): (claimableIds: string[], nowMs: number) => number {
  const firstSeen = new Map<string, number>();
  return (ids, now) => {
    const current = new Set(ids);
    for (const id of firstSeen.keys()) if (!current.has(id)) firstSeen.delete(id);
    let oldest = now;
    for (const id of ids) {
      const t = firstSeen.get(id) ?? now;
      firstSeen.set(id, t);
      if (t < oldest) oldest = t;
    }
    return (now - oldest) / 1000;
  };
}

/**
 * Samples reconcile_job_queue_lag_seconds every lagSampleMs until abort: one indexed query for the
 * claimable queued ids (at most 1000, claim order) fed to the tracker. A worker restart resets it.
 */
async function lagLoop(opts: RunWorkerOptions, metrics: Metrics): Promise<void> {
  const queue = opts.queue ?? realQueue;
  const track = createLagTracker();
  while (!opts.signal.aborted) {
    try {
      metrics.queueLag.set(track(await queue.claimableQueuedJobIds(opts.pool, 1000), Date.now()));
    } catch (e) {
      opts.logger!.warn({ err: String(e) }, 'queue lag sample failed');
    }
    await sleep(opts.lagSampleMs ?? 5000, opts.signal);
  }
}

/**
 * Self-heal: every sweepMs (and once at start), refreshes the runs left queued|running with no
 * pending job (their last refreshRunStatus never committed: worker killed after complete(), DB
 * error...). Without it such a run, and its campaign, stayed 'running' forever. Best effort: logged.
 */
async function sweepLoop(opts: RunWorkerOptions): Promise<void> {
  while (!opts.signal.aborted) {
    try {
      const healed = await realQueue.refreshStaleRuns(opts.pool);
      if (healed.length) opts.logger!.warn({ runIds: healed }, 'stale runs refreshed');
    } catch (e) {
      opts.logger!.warn({ err: String(e) }, 'stale run sweep failed');
    }
    await sleep(opts.sweepMs ?? 30_000, opts.signal);
  }
}

/**
 * One async loop per slot (+ the stale-run sweep, + the queue lag sampler when metrics are on);
 * resolves once abort was signalled and all in-flight jobs ended. Worker ids are
 * `<hostname>-<pid>-<8 hex>-<slot>`: ownership (heartbeat/complete/fail) is checked by worker_id
 * only, and identical containers share small pids, so the pid alone is not unique.
 */
export async function runWorker(options: RunWorkerOptions): Promise<void> {
  const opts = { ...options, logger: options.logger ?? createLogger() };
  const runtimeId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  await Promise.all([
    ...Array.from({ length: opts.concurrency }, (_, slot) => slotLoop(opts, slot, runtimeId)),
    sweepLoop(opts),
    ...(opts.metrics ? [lagLoop(opts, opts.metrics)] : []),
  ]);
}
