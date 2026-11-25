import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createCampaign, enqueue, markImportsDone, startRun } from '@reconcile/db';
import { presets, registerImport } from '@reconcile/ingest';
import pg from 'pg';

/**
 * End-to-end runs with REAL worker processes, for the accuracy and chaos tests (Task 18).
 *
 * A worker is `node --import tsx src/main.ts` started in apps/worker (one process: `tsx <file>`
 * would fork a second node process that a SIGKILL of the tsx parent leaves running). The bench
 * package only references that file path; it has no dependency on @reconcile/worker (the worker
 * devDepends on the bench, so the graph stays acyclic).
 */
const WORKER_DIR = fileURLToPath(new URL('../../../apps/worker/', import.meta.url));

/** Worker env for every run (reference and chaos alike). Short lease = fast crash recovery. */
export const WORKER_ENV: Record<string, string> = {
  WORKER_CONCURRENCY: '2',
  WORKER_LEASE_SECONDS: '3', // heartbeat every 1 s (lease / 3)
  WORKER_MAX_ATTEMPTS: '3',
  WORKER_POLL_MS: '50',
  WORKER_METRICS_PORT: 'off',
  IMPORT_BATCH_SIZE: '5000', // several checkpoints per file, so an import kill lands mid-file
  LOG_LEVEL: 'info',
};

/**
 * Chaos test only: every pass job (pass1..finalize) sleeps 100 ms before its COMMIT
 * (apps/worker testJobDelayMs, gated by RECONCILE_TEST_HOOKS=1 + NODE_ENV=test). Without it a pass-1
 * job lasts a few ms and a kill inside the ~0.7 s pass-1 window often found no job running.
 */
export const CHAOS_HOOK_ENV: Record<string, string> = {
  RECONCILE_TEST_HOOKS: '1',
  NODE_ENV: 'test',
  RECONCILE_TEST_JOB_DELAY_MS: '100',
};

/**
 * Chaos test, 4th kill point only: every job waits 200 ms after its handler returned (pass
 * transaction committed) and before complete() (apps/worker runtime, same gate), the at-least-once
 * replay window.
 */
export const POST_COMMIT_HOOK_ENV: Record<string, string> = {
  RECONCILE_TEST_HOOKS: '1',
  NODE_ENV: 'test',
  RECONCILE_TEST_POST_COMMIT_DELAY_MS: '200',
};

const POLL_MS = 20;
const KINDS = ['import', 'pass1', 'pass2', 'pass3', 'finalize'] as const;

/** ms after the first worker was spawned; null = not observed. */
export interface PhaseWindow {
  start: number | null;
  end: number | null;
}
export interface Timeline {
  phases: Record<string, PhaseWindow>;
  runStartedAt: number | null;
  /** duration of the startRun call (product ANALYZE transactions + run/job insert), ms. */
  startRunMs: number | null;
  end: number | null;
}

export interface LogStats {
  jobFailed: number;
  /** 'job failed' lines caused by a unique violation (23505 / duplicate key): replays retried. */
  duplicateKeyRetries: number;
  leaseLost: number;
  /** skippedAlreadyCommitted of each 'import done' line (> 0 = resumed from a checkpoint). */
  importResumedFrom: number[];
  tail: string[];
}

export interface KillEvidence {
  atMs: number;
  pid: number;
  /** signal the killed process actually exited with (child 'exit' event), e.g. SIGKILL. */
  signal?: string | null;
  /** jobs the killed worker held (status running, its worker_id) right after its death. */
  runningJobs: { id: string; kind: string; attempts: number; leaseLive: boolean; committedMatches: number }[];
  imports: { side: string; status: string; rowsCommitted: number; totalRows: number }[];
}

export interface Snapshot {
  /** `side:external_id,...|pass|status|kind|score`, sorted (items sorted, natural keys). */
  matches: string[];
  /** `type|status|reason|side:external_id,...`, sorted. */
  anomalies: string[];
  stats: Record<string, string | null>;
  /** transactions per side, distinct (side, external_id), import_errors, run and campaign status. */
  counts: Record<string, string | number>;
}

export interface PipelineResult {
  campaignId: string;
  runId: string;
  runStatus: string;
  wallMs: number;
  timeline: Timeline;
  kill: KillEvidence | null;
  recovery: {
    restarts: number;
    attemptsByKind: Record<string, { maxAttempts: number; retried: number }>;
    killedJobsFinal: { id: string; kind: string; status: string; attempts: number }[];
  };
  logs: LogStats;
  snapshot: Snapshot;
}

export interface PipelineOptions {
  dbUrl: string;
  datasetDir: string;
  /** SIGKILL a worker (the last spawned one) this long after the start, then start a replacement. */
  killAfterMs?: number;
  timeoutMs?: number;
  /** Extra worker env on top of WORKER_ENV (e.g. CHAOS_HOOK_ENV). */
  workerEnv?: Record<string, string>;
  /** Worker processes started at once (default 1). */
  workers?: number;
  /** Every parsed JSON log line of every worker (benchmark: per-job durations). */
  onLog?: (line: Record<string, unknown>) => void;
  /** Called with each worker pid right after its spawn (benchmark: RSS sampling). */
  onSpawn?: (pid: number) => void;
  /** Read the complete snapshot at the end (default true; the benchmark skips it); 'digest' = hashed lists (10M). */
  snapshot?: boolean | 'digest';
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function countRows(path: string): Promise<number> {
  let n = -1; // header
  for await (const line of createInterface({ input: createReadStream(path) })) if (line !== '') n++;
  return n;
}

interface Worker {
  child: ChildProcess;
  logs: LogStats;
  killed: boolean;
}

function spawnWorker(dbUrl: string, extraEnv: Record<string, string> = {}, onLog?: (line: Record<string, unknown>) => void): Worker {
  const env: NodeJS.ProcessEnv = { ...process.env, ...WORKER_ENV, ...extraEnv, DATABASE_URL: dbUrl };
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: WORKER_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid !== undefined) spawnedPids.add(child.pid);
  const logs: LogStats = { jobFailed: 0, duplicateKeyRetries: 0, leaseLost: 0, importResumedFrom: [], tail: [] };
  const onLine = (line: string): void => {
    if (line === '') return;
    let o: { msg?: string; err?: string; skippedAlreadyCommitted?: number; level?: number } | null = null;
    try {
      o = JSON.parse(line);
    } catch {
      /* not JSON (e.g. a stack trace on stderr) */
    }
    if (o && onLog) onLog(o as Record<string, unknown>);
    if (o?.msg === 'job failed') {
      logs.jobFailed++;
      if (/23505|duplicate key/.test(String(o.err))) logs.duplicateKeyRetries++;
    }
    if (o?.msg === 'lease lost') logs.leaseLost++;
    if (o?.msg === 'import done') logs.importResumedFrom.push(o.skippedAlreadyCommitted ?? 0);
    if (!o || (o.level ?? 0) >= 40) {
      logs.tail.push(line.slice(0, 500));
      if (logs.tail.length > 30) logs.tail.shift();
    }
  };
  createInterface({ input: child.stdout! }).on('line', onLine);
  createInterface({ input: child.stderr! }).on('line', onLine);
  const w = { child, logs, killed: false };
  liveWorkers.add(w);
  child.once('exit', () => liveWorkers.delete(w));
  return w;
}

/** The run ended before `killAfterMs`: nothing was killed. Carries the run's timeline for a retry. */
export class KillNotFiredError extends Error {
  constructor(
    readonly killAfterMs: number,
    readonly timeline: Timeline,
  ) {
    super(`kill at ${killAfterMs} ms never fired: the run ended first (timeline ${JSON.stringify(timeline)})`);
    this.name = 'KillNotFiredError';
  }
}

/** pid of every worker child spawned by this process (leak check). */
export const spawnedPids = new Set<number>();

/** Workers of this process not yet exited (benchmark signal handler: stopAllWorkers). */
const liveWorkers = new Set<Worker>();

/** Stops every still-running worker child (SIGTERM, SIGKILL after `killAfterMs`); never throws. */
export async function stopAllWorkers(killAfterMs = 10_000): Promise<void> {
  await Promise.all([...liveWorkers].map((w) => stopWorker(w, killAfterMs)));
}

const alive = (c: ChildProcess): boolean => c.exitCode === null && c.signalCode === null;

/** SIGTERM (graceful), SIGKILL after 10 s; resolves once the process exited. Never throws. */
export async function stopWorker(w: Worker, killAfterMs = 10_000): Promise<void> {
  if (!alive(w.child)) return;
  const exited = once(w.child, 'exit').catch(() => {});
  w.child.kill('SIGTERM');
  const t = setTimeout(() => w.child.kill('SIGKILL'), killAfterMs);
  await exited;
  clearTimeout(t);
}

/**
 * Creates a campaign on `dbUrl`, registers both files of `datasetDir` (csvFr profile) with their
 * `import` jobs, spawns a worker, starts the run once both imports are done (what the API's
 * POST /runs does; startRun ANALYZEs transactions, R31) and waits for the run to end. With `killAfterMs` the last spawned worker is SIGKILLed at
 * that time and a replacement is started at once (it reclaims the dead worker's jobs when their
 * leases expire). Every child process is stopped before returning or throwing.
 */
export async function runPipeline(opts: PipelineOptions): Promise<PipelineResult> {
  const pool = new pg.Pool({ connectionString: opts.dbUrl, max: 3 });
  pool.on('error', () => {});
  const workers: Worker[] = [];
  try {
    const { id: campaignId } = await createCampaign(pool, { name: 'bench' });
    const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ($1, $2) RETURNING id`, [
      `bench-csvfr-${campaignId}`,
      JSON.stringify(presets.csvFr),
    ]);
    const totals: Record<string, number> = {};
    for (const side of ['ledger', 'bank'] as const) {
      const filePath = join(opts.datasetDir, `${side}.csv`);
      totals[side] = await countRows(filePath);
      const { importId } = await registerImport(pool, { campaignId, side, filePath, sourceProfileId: sp.rows[0].id });
      await enqueue(pool, [{ runId: null, campaignId, kind: 'import', phase: 0, params: { importId } }]);
    }

    const timeline: Timeline = {
      phases: Object.fromEntries(KINDS.map((k) => [k, { start: null, end: null }])),
      runStartedAt: null,
      startRunMs: null,
      end: null,
    };
    let kill: KillEvidence | null = null;
    let runId: string | null = null;
    let runStatus = 'running';
    let allTerminalSince: number | null = null;
    const deadline = opts.timeoutMs ?? 8 * 60_000;
    const t0 = performance.now();
    const now = (): number => Math.round(performance.now() - t0);
    const nWorkers = opts.workers ?? 1;
    const spawnOne = (): void => {
      const w = spawnWorker(opts.dbUrl, opts.workerEnv, opts.onLog);
      workers.push(w);
      if (w.child.pid !== undefined) opts.onSpawn?.(w.child.pid);
    };
    for (let i = 0; i < nWorkers; i++) spawnOne();

    for (;;) {
      const w = workers[workers.length - 1]!;
      for (const x of workers) {
        if (!alive(x.child) && !x.killed) {
          throw new Error(`worker exited unexpectedly (code ${x.child.exitCode}): ${x.logs.tail.join('\n')}`);
        }
      }
      if (now() > deadline) throw new Error(`run not finished after ${deadline} ms: ${JSON.stringify(timeline)}`);

      if (opts.killAfterMs !== undefined && !kill && now() >= opts.killAfterMs) {
        const exited = once(w.child, 'exit');
        w.killed = true;
        w.child.kill('SIGKILL');
        const [, exitSignal] = (await exited) as [number | null, NodeJS.Signals | null];
        const atMs = now();
        const pid = w.child.pid!;
        const jobs = await pool.query(
          `SELECT j.id, j.kind, j.attempts, j.lease_until > now() AS lease_live,
                  (SELECT count(*) FROM matches m WHERE m.job_id = j.id)::int AS committed
           FROM jobs j WHERE j.campaign_id = $1 AND j.status = 'running' AND j.worker_id LIKE $2 ORDER BY j.id`,
          [campaignId, `${hostname()}-${pid}-%`], // worker ids: <hostname>-<pid>-<8 hex>-<slot>, local child
        );
        const imps = await pool.query(`SELECT side, status, rows_committed FROM imports WHERE campaign_id = $1 ORDER BY side`, [campaignId]);
        kill = {
          atMs,
          pid,
          signal: exitSignal,
          runningJobs: jobs.rows.map((r) => ({ id: r.id, kind: r.kind, attempts: r.attempts, leaseLive: r.lease_live, committedMatches: r.committed })),
          imports: imps.rows.map((r) => ({ side: r.side, status: r.status, rowsCommitted: Number(r.rows_committed), totalRows: totals[r.side]! })),
        };
        spawnOne();
        continue;
      }

      const t = now();
      const { rows } = await pool.query(
        `SELECT kind, count(*) FILTER (WHERE status IN ('running', 'done', 'failed')) AS started,
                count(*) FILTER (WHERE status IN ('done', 'failed')) AS ended, count(*) AS total
         FROM jobs WHERE campaign_id = $1 GROUP BY kind`,
        [campaignId],
      );
      for (const r of rows) {
        const p = timeline.phases[r.kind]!;
        if (p.start === null && Number(r.started) > 0) p.start = t;
        if (p.end === null && Number(r.ended) === Number(r.total)) p.end = t;
      }

      if (runId === null) {
        const imps = await pool.query(`SELECT status FROM imports WHERE campaign_id = $1`, [campaignId]);
        if (imps.rows.some((r) => r.status === 'failed')) throw new Error(`an import failed: ${w.logs.tail.join('\n')}`);
        if (imps.rows.every((r) => r.status === 'done')) {
          await markImportsDone(pool, campaignId);
          const s0 = performance.now();
          runId = (await startRun(pool, campaignId)).runId;
          timeline.startRunMs = Math.round(performance.now() - s0);
          timeline.runStartedAt = now();
        }
      } else {
        const st = await pool.query(`SELECT status FROM campaign_runs WHERE id = $1`, [runId]);
        runStatus = st.rows[0].status;
        if (runStatus !== 'running') {
          timeline.end = now();
          break;
        }
        // R24 guard: every job terminal but the run still `running` means nobody refreshed it.
        const pending = rows.some((r) => r.kind !== 'import' && Number(r.ended) < Number(r.total));
        if (pending) allTerminalSince = null;
        else if (allTerminalSince === null) allTerminalSince = t;
        else if (t - allTerminalSince > 10_000) throw new Error(`run ${runId} stuck 'running' although all its jobs are terminal`);
      }
      await sleep(POLL_MS);
    }
    const wallMs = now();
    await Promise.all(workers.map(stopWorker));
    if (opts.killAfterMs !== undefined && !kill) throw new KillNotFiredError(opts.killAfterMs, timeline);

    const att = await pool.query(
      `SELECT kind, max(attempts) AS max, count(*) FILTER (WHERE attempts > 1) AS retried FROM jobs WHERE campaign_id = $1 GROUP BY kind`,
      [campaignId],
    );
    const killedIds = kill?.runningJobs.map((j) => j.id) ?? [];
    const fin = await pool.query(`SELECT id, kind, status, attempts FROM jobs WHERE id = ANY ($1::bigint[]) ORDER BY id`, [killedIds]);
    const logs: LogStats = { jobFailed: 0, duplicateKeyRetries: 0, leaseLost: 0, importResumedFrom: [], tail: [] };
    for (const w of workers) {
      logs.jobFailed += w.logs.jobFailed;
      logs.duplicateKeyRetries += w.logs.duplicateKeyRetries;
      logs.leaseLost += w.logs.leaseLost;
      logs.importResumedFrom.push(...w.logs.importResumedFrom);
      logs.tail.push(...w.logs.tail.slice(-5));
    }
    return {
      campaignId,
      runId: runId!,
      runStatus,
      wallMs,
      timeline,
      kill,
      recovery: {
        restarts: workers.length - 1,
        attemptsByKind: Object.fromEntries(att.rows.map((r) => [r.kind, { maxAttempts: r.max, retried: Number(r.retried) }])),
        killedJobsFinal: fin.rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status, attempts: r.attempts })),
      },
      logs,
      snapshot: opts.snapshot === false ? { matches: [], anomalies: [], stats: {}, counts: {} } : await snapshot(pool, campaignId, runId!, { digest: opts.snapshot === 'digest' }),
    };
  } finally {
    await Promise.all(workers.map(stopWorker));
    await pool.end().catch(() => {});
  }
}

/**
 * Complete, order-independent result of a campaign, with natural keys (`side:external_id`) so two
 * databases compare whatever their serial ids. Anomaly `details` hold serial ids and are not
 * compared, except `details.reason` (pass 3) and `details.key` (duplicate).
 */
export async function snapshot(db: pg.Pool, campaignId: string, runId: string, opts: { digest?: boolean } = {}): Promise<Snapshot> {
  if (opts.digest) return digestSnapshot(db, campaignId, runId);
  const m = await db.query(
    `SELECT m.pass, m.status, m.kind, m.score::text AS score,
            array_agg(t.side || ':' || t.external_id || CASE WHEN mi.active THEN '' ELSE '!' END) AS items
     FROM matches m JOIN match_items mi ON mi.match_id = m.id JOIN transactions t ON t.id = mi.transaction_id
     WHERE m.campaign_id = $1 GROUP BY m.id`,
    [campaignId],
  );
  const a = await db.query(
    `SELECT a.type, a.status, coalesce(a.details->>'reason', a.details->>'key', '') AS reason,
            (SELECT coalesce(array_agg(t.side || ':' || t.external_id), '{}') FROM unnest(a.transaction_ids) x(id)
             JOIN transactions t ON t.id = x.id) AS items
     FROM anomalies a WHERE a.campaign_id = $1`,
    [campaignId],
  );
  const sorted = (xs: string[]): string => [...xs].sort().join(',');
  return {
    matches: m.rows.map((r) => `${sorted(r.items)}|${r.pass}|${r.status}|${r.kind}|${r.score}`).sort(),
    anomalies: a.rows.map((r) => `${r.type}|${r.status}|${r.reason}|${sorted(r.items)}`).sort(),
    ...(await statsAndCounts(db, campaignId, runId)),
  };
}

/**
 * The same matches and anomaly lines as `snapshot`, built, sorted (byte order = JS sort order for
 * these ASCII lines) and streamed by Postgres into one sha256 per list: a 10M campaign's ~5M match
 * lines never sit in Node's heap. Each list becomes `['sha256:<hex> lines=<n>']`, which
 * `diffSnapshots` compares like any list (a mismatch then shows the two digests, not the lines).
 */
async function digestSnapshot(db: pg.Pool, campaignId: string, runId: string): Promise<Snapshot> {
  const item = `t.side || ':' || t.external_id`;
  const mItem = `${item} || CASE WHEN mi.active THEN '' ELSE '!' END`;
  const matchesSql = `SELECT line FROM (
      SELECT string_agg(${mItem}, ',' ORDER BY (${mItem}) COLLATE "C") || '|' || m.pass || '|' || m.status || '|' || m.kind || '|' || m.score::text AS line
      FROM matches m JOIN match_items mi ON mi.match_id = m.id JOIN transactions t ON t.id = mi.transaction_id
      WHERE m.campaign_id = $1 GROUP BY m.id) x ORDER BY line COLLATE "C"`;
  const anomaliesSql = `SELECT line FROM (
      SELECT a.type || '|' || a.status || '|' || coalesce(a.details->>'reason', a.details->>'key', '') || '|' ||
             coalesce((SELECT string_agg(${item}, ',' ORDER BY (${item}) COLLATE "C") FROM unnest(a.transaction_ids) x(id) JOIN transactions t ON t.id = x.id), '') AS line
      FROM anomalies a WHERE a.campaign_id = $1) x ORDER BY line COLLATE "C"`;
  const digest = async (sql: string): Promise<string> => {
    const c = await db.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`DECLARE snap NO SCROLL CURSOR FOR ${sql.replace('$1', String(BigInt(campaignId)))}`);
      const h = createHash('sha256');
      let n = 0;
      for (;;) {
        const { rows } = await c.query<{ line: string }>('FETCH 50000 FROM snap');
        if (rows.length === 0) break;
        for (const r of rows) h.update(n++ === 0 ? r.line : `\n${r.line}`);
      }
      await c.query('COMMIT');
      return `sha256:${h.digest('hex')} lines=${n}`;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };
  return { matches: [await digest(matchesSql)], anomalies: [await digest(anomaliesSql)], ...(await statsAndCounts(db, campaignId, runId)) };
}

async function statsAndCounts(db: pg.Pool, campaignId: string, runId: string): Promise<Pick<Snapshot, 'stats' | 'counts'>> {
  const s = await db.query(
    `SELECT imported::text, matched::text, unmatched::text, anomalies::text, match_rate::text FROM run_stats WHERE run_id = $1`,
    [runId],
  );
  const c = await db.query(
    `SELECT (SELECT count(*) FROM transactions WHERE campaign_id = $1 AND side = 'ledger')::int AS ledger,
            (SELECT count(*) FROM transactions WHERE campaign_id = $1 AND side = 'bank')::int AS bank,
            (SELECT count(DISTINCT (side, external_id)) FROM transactions WHERE campaign_id = $1)::int AS distinct_ids,
            (SELECT count(*) FROM import_errors e JOIN imports i ON i.id = e.import_id WHERE i.campaign_id = $1)::int AS import_errors,
            (SELECT status FROM campaign_runs WHERE id = $2) AS run_status,
            (SELECT status FROM campaigns WHERE id = $1) AS campaign_status`,
    [campaignId, runId],
  );
  return { stats: s.rows[0] ?? {}, counts: c.rows[0] };
}

/** Differences between two snapshots; `{}` when identical. Lists are capped at 20 entries. */
export function diffSnapshots(ref: Snapshot, got: Snapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const minus = (x: string[], y: string[]): string[] => {
    const left = new Map<string, number>();
    for (const v of y) left.set(v, (left.get(v) ?? 0) + 1);
    const res: string[] = [];
    for (const v of x) {
      const n = left.get(v) ?? 0;
      if (n > 0) left.set(v, n - 1);
      else res.push(v);
    }
    return res;
  };
  for (const k of ['matches', 'anomalies'] as const) {
    const onlyRef = minus(ref[k], got[k]);
    const onlyGot = minus(got[k], ref[k]);
    if (onlyRef.length || onlyGot.length) {
      out[k] = { onlyInReference: onlyRef.length, onlyInChaos: onlyGot.length, reference: onlyRef.slice(0, 20), chaos: onlyGot.slice(0, 20) };
    }
  }
  for (const k of ['stats', 'counts'] as const) {
    const keys = new Set([...Object.keys(ref[k]), ...Object.keys(got[k])]);
    const d: Record<string, unknown> = {};
    for (const f of keys) {
      const r = (ref[k] as Record<string, unknown>)[f];
      const g = (got[k] as Record<string, unknown>)[f];
      if (r !== g) d[f] = { reference: r, chaos: g };
    }
    if (Object.keys(d).length) out[k] = d;
  }
  return out;
}

export interface ChaosOptions {
  datasetDir: string;
  killAfterMs: number;
  /** Database for the chaos run (fresh, migrated). */
  chaosDbUrl: string;
  /** Reference run already made on an identical dataset; otherwise one is made on referenceDbUrl. */
  reference?: PipelineResult;
  referenceDbUrl?: string;
  /** Extra worker env for both runs (the reference must be made with the same one). */
  workerEnv?: Record<string, string>;
  /** Worker processes of both runs (default 1); the chaos run kills the last spawned one. */
  workers?: number;
  /** Compare digest snapshots (memory-safe at 10M); a given `reference` must carry a digest snapshot too. */
  digest?: boolean;
  timeoutMs?: number;
}

/**
 * Reference run (uninterrupted, real worker processes) vs chaos run on an identical dataset in
 * another database (a worker SIGKILLed after `killAfterMs`, a replacement resumes); compares
 * the complete snapshots (or their digests).
 */
export async function runChaos(opts: ChaosOptions): Promise<{ identical: boolean; diff: Record<string, unknown>; reference: PipelineResult; chaos: PipelineResult }> {
  let reference = opts.reference;
  const common = { datasetDir: opts.datasetDir, workerEnv: opts.workerEnv, workers: opts.workers, timeoutMs: opts.timeoutMs, snapshot: opts.digest ? ('digest' as const) : true };
  if (!reference) {
    if (!opts.referenceDbUrl) throw new Error('runChaos needs a reference result or a referenceDbUrl');
    reference = await runPipeline({ ...common, dbUrl: opts.referenceDbUrl });
  }
  const chaos = await runPipeline({ ...common, dbUrl: opts.chaosDbUrl, killAfterMs: opts.killAfterMs });
  const diff = diffSnapshots(reference.snapshot, chaos.snapshot);
  return { identical: Object.keys(diff).length === 0, diff, reference, chaos };
}
