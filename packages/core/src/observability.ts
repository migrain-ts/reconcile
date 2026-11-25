/**
 * Observability factories (R13): logger, metrics, job spans, tracing init. Nothing happens at
 * import time: no global registry, no timer; each process builds its own registry and logger.
 */
import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { pino, type DestinationStream, type Logger as PinoLogger, type LoggerOptions } from 'pino';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

export type { Registry } from 'prom-client';

/** pino options shared by the worker logger and the API's Fastify logger: level from LOG_LEVEL (info). */
export function loggerOptions(env: NodeJS.ProcessEnv = process.env): LoggerOptions {
  return { level: env.LOG_LEVEL || 'info' };
}

/** JSON logger (pino). `destination` defaults to stdout; tests pass a stream. */
export function createLogger(opts: { destination?: DestinationStream; env?: NodeJS.ProcessEnv } = {}): PinoLogger {
  return opts.destination ? pino(loggerOptions(opts.env), opts.destination) : pino(loggerOptions(opts.env));
}

/** 10 ms ... 1 h. */
export const PASS_DURATION_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];
const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

/**
 * All metrics of Reconcile on `registry` (a fresh one by default), plus prom-client's default
 * process metrics (collected on scrape). Labels are bounded: never an id.
 */
export function createMetrics(registry: Registry = new Registry()) {
  collectDefaultMetrics({ register: registry });
  const registers = [registry];
  return {
    registry,
    importRows: new Counter({
      name: 'reconcile_import_rows_total',
      help: 'Transactions committed by import jobs (per batch commit; rejected lines excluded)',
      registers,
    }),
    passDuration: new Histogram({
      name: 'reconcile_pass_duration_seconds',
      help: 'Duration of successful pass jobs (pass1, pass2, pass3, finalize)',
      labelNames: ['pass'] as const,
      buckets: PASS_DURATION_BUCKETS,
      registers,
    }),
    passRowsResolved: new Counter({
      name: 'reconcile_pass_rows_resolved_total',
      help: 'Transactions resolved by a pass job: placed in a new match (pass1-3), flagged orphan (finalize)',
      labelNames: ['pass'] as const,
      registers,
    }),
    jobs: new Counter({
      name: 'reconcile_jobs_total',
      help: 'Job executions by outcome: done, retried, failed, lease_lost',
      labelNames: ['kind', 'status'] as const,
      registers,
    }),
    queueLag: new Gauge({
      name: 'reconcile_job_queue_lag_seconds',
      help: 'Seconds since the oldest currently claimable queued job became claimable (first seen by the worker sampler; 0 when none)',
      registers,
    }),
    httpDuration: new Histogram({
      name: 'reconcile_http_request_duration_seconds',
      help: 'API request duration by method, route pattern and status',
      labelNames: ['method', 'route', 'status'] as const,
      buckets: HTTP_BUCKETS,
      registers,
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** Runs `fn` in an active span `job <kind>`; an error sets status ERROR and is rethrown. */
export function withJobSpan<T>(
  tracer: Tracer,
  job: { id: string; runId: string | null; kind: string; attempts: number },
  fn: () => Promise<T>,
): Promise<T> {
  const attributes = { 'job.id': job.id, 'job.kind': job.kind, 'job.attempt': job.attempts, ...(job.runId ? { 'run.id': job.runId } : {}) };
  return tracer.startActiveSpan(`job ${job.kind}`, { attributes }, async (span) => {
    try {
      return await fn();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      span.recordException(e instanceof Error ? e : message);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      throw e;
    } finally {
      span.end();
    }
  });
}

/**
 * Starts the OpenTelemetry SDK (OTLP/HTTP trace exporter, traces only) when
 * OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise does nothing and @opentelemetry/api stays a no-op.
 * Returns the shutdown function (flushes pending spans), or null.
 */
export async function initTracing(
  serviceName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<(() => Promise<void>) | null> {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) return null;
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
  const sdk = new NodeSDK({
    serviceName,
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [],
  });
  sdk.start();
  return () => sdk.shutdown();
}
