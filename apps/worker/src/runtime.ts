import type { Pool } from 'pg';
import { claimNext, complete, fail, heartbeat, type Job, type JobKind } from '@reconcile/db';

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
    await handler(ctx, job);
    await complete(pool, job.id, ctx.workerId);
  } catch (e) {
    ctx.logger.error({ jobId: job.id, err: String(e) }, 'job failed');
    await fail(pool, job.id, ctx.workerId, e instanceof Error ? e.message : String(e), maxAttempts);
  } finally {
    clearInterval(timer);
  }
}

async function slotLoop(opts: RunWorkerOptions, slot: number): Promise<void> {
  const { pool, signal, pollMs, leaseSeconds, maxAttempts } = opts;
  const logger = opts.logger ?? consoleLogger;
  const ctx: JobContext = { pool, logger, workerId: `${process.pid}-${slot}` };
  while (!signal.aborted) {
    try {
      const job = await claimNext(pool, ctx.workerId, leaseSeconds, maxAttempts);
      if (!job) {
        await sleep(pollMs, signal);
        continue;
      }
      await execute(opts, ctx, job);
    } catch (e) {
      console.error(`worker ${ctx.workerId} loop error: ${String(e)}`);
      await sleep(pollMs, signal);
    }
  }
}

/** One async loop per slot; resolves once abort was signalled and all in-flight jobs ended. */
export async function runWorker(opts: RunWorkerOptions): Promise<void> {
  await Promise.all(Array.from({ length: opts.concurrency }, (_, slot) => slotLoop(opts, slot)));
}
