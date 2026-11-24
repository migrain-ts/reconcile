import type { Pool } from 'pg';
import * as realQueue from '@reconcile/db';
import type { Job, JobKind } from '@reconcile/db';

/** Queue operations; injectable for tests. */
export type Queue = Pick<typeof realQueue, 'claimNext' | 'heartbeat' | 'complete' | 'fail'>;

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const consoleLogger: Logger = {
  info: (obj, msg) => console.log(msg ?? '', JSON.stringify(obj)),
  warn: (obj, msg) => console.warn(msg ?? '', JSON.stringify(obj)),
  error: (obj, msg) => console.error(msg ?? '', JSON.stringify(obj)),
};

export interface JobContext {
  pool: Pool;
  logger: Logger;
  workerId: string;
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
  logger?: Logger;
  /** Defaults to the real db queue. */
  queue?: Queue;
}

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
  const { pool, leaseSeconds, maxAttempts } = opts;
  const { heartbeat, complete, fail } = opts.queue ?? realQueue;
  const handler = opts.handlers[job.kind];
  if (!handler) {
    await fail(pool, job.id, ctx.workerId, `no handler for kind ${job.kind}`, maxAttempts);
    return;
  }
  const timer = setInterval(() => {
    heartbeat(pool, job.id, ctx.workerId, leaseSeconds)
      .then((ok) => {
        if (!ok) ctx.logger.warn({ jobId: job.id, workerId: ctx.workerId }, 'lease lost');
      })
      .catch((e) => ctx.logger.error({ jobId: job.id, err: String(e) }, 'heartbeat failed'));
  }, (leaseSeconds / 3) * 1000);
  try {
    let handled = false;
    try {
      await handler(ctx, job);
      handled = true;
    } catch (e) {
      ctx.logger.error({ jobId: job.id, err: String(e) }, 'job failed');
      await fail(pool, job.id, ctx.workerId, e instanceof Error ? e.message : String(e), maxAttempts);
    }
    if (handled) {
      try {
        await complete(pool, job.id, ctx.workerId);
      } catch (e) {
        // Handler succeeded: leave the job to lease expiry (at-least-once), never fail it.
        ctx.logger.error({ jobId: job.id, err: String(e) }, 'complete failed');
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
    ctx.logger.error({ jobId: job.id, runId: job.runId, err: String(e) }, 'run status refresh failed');
  }
}

async function slotLoop(opts: RunWorkerOptions, slot: number): Promise<void> {
  const { pool, signal, pollMs, leaseSeconds, maxAttempts } = opts;
  const logger = opts.logger ?? consoleLogger;
  const ctx: JobContext = { pool, logger, workerId: `${process.pid}-${slot}` };
  while (!signal.aborted) {
    try {
      const job = await (opts.queue ?? realQueue).claimNext(pool, ctx.workerId, leaseSeconds, maxAttempts);
      if (!job) {
        await sleep(pollMs, signal);
        continue;
      }
      await execute(opts, ctx, job);
      await refreshRun(pool, ctx, job);
    } catch (e) {
      logger.error({ workerId: ctx.workerId, err: String(e) }, 'worker loop error');
      await sleep(pollMs, signal);
    }
  }
}

/** One async loop per slot; resolves once abort was signalled and all in-flight jobs ended. */
export async function runWorker(opts: RunWorkerOptions): Promise<void> {
  await Promise.all(Array.from({ length: opts.concurrency }, (_, slot) => slotLoop(opts, slot)));
}
