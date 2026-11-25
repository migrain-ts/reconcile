import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { anomaliesPage, getReport, matchesPage, runMigrations, transactionsPage } from '@reconcile/db';
import pg from 'pg';
import { evaluateAccuracy } from './accuracy.js';
import { budgetMetrics, checkBudgets, formatBudgetTable, type Budgets } from './budgets.js';
import { runPipeline, stopAllWorkers } from './chaos.js';
import { defaultMix, generateDataset } from './generate.js';
import { captureHardware, tryExec } from './hardware.js';
import { renderMarkdown, summarizePasses, type BenchResult, type Explain, type JobTiming, type ProcessMemory } from './report.js';

/**
 * `pnpm bench --size 100k|1m|10m [--per-side] [--workers N] [--concurrency M] [--seed S]
 *  [--assert-budgets] [--database-url URL] [--keep-db] [--pg-container NAME|none] [--out-dir DIR] [--tag T]`
 *
 * Generates (or reuses) the dataset, creates a FRESH database on the server of `--database-url`,
 * migrates it, then drives the product path with real worker processes (runPipeline: import jobs,
 * startRun with its own ANALYZE, passes, finalize), and measures. No bench-only DB tricks (R33).
 * Writes docs/benchmarks/<date>-<size>[-per-side][-<tag>].md and .json (rewritten after each stage,
 * so an interrupted run keeps partial evidence).
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const BENCH_DIR = fileURLToPath(new URL('../', import.meta.url));
const WORKER_PASSES = new URL('../../../apps/worker/src/passes/', import.meta.url);
const exec = promisify(execFile);

export const DEFAULT_DB_URL = 'postgres://reconcile:reconcile@127.0.0.1:55432/reconcile';
export const DEFAULT_CONTAINER = 'reconcile-postgres-bench';

/** Worker env of the benchmark (and of chaos-bench): product defaults (apps/worker/src/config.ts, IMPORT_BATCH_SIZE of the import handler), concurrency 1. */
export const BENCH_WORKER_ENV: Record<string, string> = {
  WORKER_CONCURRENCY: '1',
  WORKER_LEASE_SECONDS: '60',
  WORKER_POLL_MS: '500',
  WORKER_MAX_ATTEMPTS: '3',
  IMPORT_BATCH_SIZE: '20000',
  WORKER_METRICS_PORT: 'off',
  LOG_LEVEL: 'info',
};

export interface BenchOptions {
  size: keyof typeof TOTALS;
  perSide: boolean;
  workers: number;
  concurrency: number;
  seed: number;
  assertBudgets: boolean;
  databaseUrl: string;
  keepDb: boolean;
  /** Docker container of the Postgres under test (limits + memory sampling); null = not Docker. */
  pgContainer: string | null;
  outDir: string;
  tag: string | null;
}

/** 300k, 3m and 5m: intermediate sizes of the pass-3 scaling sweep (Task 22b); no budgets for them. */
const TOTALS = { '100k': 100_000, '300k': 300_000, '1m': 1_000_000, '3m': 3_000_000, '5m': 5_000_000, '10m': 10_000_000 } as const;

/**
 * Generator `total` (rows over both files) for a size. Default: the size is the TOTAL over both
 * sides (as the accuracy/chaos tests: 100k = 100 000 rows). `--per-side`: 2.1 x size, so both files
 * have at least `size` rows with the default mix (ledger ~51.7%, bank ~48.3%; the generator CLI's
 * `10m-per-side` = 21M, same rule).
 */
export function benchTotal(size: BenchOptions['size'], perSide: boolean): number {
  return perSide ? Math.round(TOTALS[size] * 2.1) : TOTALS[size];
}

export function parseBenchArgs(argv: string[]): BenchOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      size: { type: 'string', default: '100k' },
      'per-side': { type: 'boolean', default: false },
      // defaults from the 1M sweep (docs/ARCHITECTURE.md, bench / benchmark): pass 3 is CPU-bound
      // TypeScript, so it scales with processes, not with slots sharing one Node thread
      workers: { type: 'string', default: '4' },
      concurrency: { type: 'string', default: '1' },
      seed: { type: 'string', default: '1' },
      'assert-budgets': { type: 'boolean', default: false },
      'database-url': { type: 'string' },
      'keep-db': { type: 'boolean', default: false },
      'pg-container': { type: 'string' },
      'out-dir': { type: 'string' },
      tag: { type: 'string' },
    },
    strict: true,
  });
  const size = values.size!.toLowerCase();
  if (!(size in TOTALS)) throw new Error(`invalid --size "${values.size}" (expected ${Object.keys(TOTALS).join(', ')})`);
  const posInt = (name: string, v: string): number => {
    if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 64) throw new Error(`--${name} must be an integer in 1..64 (got "${v}")`);
    return Number(v);
  };
  if (!/^\d+$/.test(values.seed!) || Number(values.seed) > 0xffffffff) throw new Error(`invalid --seed "${values.seed}"`);
  if (values.tag !== undefined && !/^[\w-]+$/.test(values.tag)) throw new Error(`invalid --tag "${values.tag}"`);
  const databaseUrl = values['database-url'] ?? DEFAULT_DB_URL;
  // Default container only for the default URL; another server is not assumed to be Docker.
  const c = values['pg-container'] ?? (values['database-url'] ? 'none' : DEFAULT_CONTAINER);
  return {
    size: size as BenchOptions['size'],
    perSide: values['per-side']!,
    workers: posInt('workers', values.workers!),
    concurrency: posInt('concurrency', values.concurrency!),
    seed: Number(values.seed),
    assertBudgets: values['assert-budgets']!,
    databaseUrl,
    keepDb: values['keep-db']!,
    pgContainer: c === 'none' ? null : c,
    // relative to where `pnpm bench` was typed (pnpm runs the script in packages/bench, INIT_CWD = invocation dir)
    outDir: values['out-dir'] ? resolve(process.env.INIT_CWD ?? process.cwd(), values['out-dir']) : join(REPO, 'docs/benchmarks'),
    tag: values.tag ?? null,
  };
}

/** `docker stats` MemUsage ("1.23GiB / 6.27GiB") -> MB; null when unparsable. */
export function parseDockerMem(s: string): number | null {
  const m = /^\s*([\d.]+)\s*([KMGT]i?B|B)\b/.exec(s);
  if (!m) return null;
  const mult: Record<string, number> = { B: 1 / 2 ** 20, KiB: 1 / 1024, KB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024, TiB: 2 ** 20, TB: 2 ** 20 };
  const f = mult[m[2]!];
  return f === undefined ? null : Number(m[1]) * f;
}

/** Database URL without its password (reports). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return 'unparsable url';
  }
}

/**
 * Signal cleanup (SIGINT/SIGTERM): stop the samplers, stop every worker child (SIGTERM, then SIGKILL),
 * drop the bench database. Each step is attempted even if an earlier one failed; never throws.
 */
export async function signalCleanup(steps: { stopSamplers: () => void; stopWorkers: () => Promise<void>; dropDb: () => Promise<void> }): Promise<void> {
  try {
    steps.stopSamplers();
  } catch {
    /* best effort */
  }
  await steps.stopWorkers().catch((e) => console.error(`stopping workers failed: ${String(e)}`));
  await steps.dropDb().catch((e) => console.error(`drop failed: ${String(e)}`));
}

/** Exit code of the signal being handled (130 SIGINT, 143 SIGTERM); null while none. */
let signalled: number | null = null;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const log = (msg: string): void => console.log(`[bench ${new Date().toISOString().slice(11, 19)}] ${msg}`);

async function explain(c: pg.PoolClient | pg.Pool, sql: string, params: unknown[]): Promise<{ plan: string; ms: number | null }> {
  const { rows } = await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
  const m = /Execution Time: ([\d.]+) ms/.exec(plan);
  return { plan, ms: m ? Number(m[1]) : null };
}

async function main(): Promise<void> {
  const o = parseBenchArgs(process.argv.slice(2));
  const sizeKey = `${o.size}${o.perSide ? '-per-side' : ''}`;
  const date = new Date().toISOString().slice(0, 10);
  const base = `${date}-${sizeKey}${o.tag ? `-${o.tag}` : ''}`;
  await mkdir(o.outDir, { recursive: true });
  const totalRows = benchTotal(o.size, o.perSide);
  const workerEnv: Record<string, string> = { ...BENCH_WORKER_ENV, WORKER_CONCURRENCY: String(o.concurrency) };
  const r: BenchResult = {
    meta: {
      date: new Date().toISOString(),
      gitSha: tryExec('git', ['-C', REPO, 'rev-parse', 'HEAD']) ?? 'unknown',
      // the reports written by the bench itself (docs/benchmarks) do not make the code dirty
      gitDirty: (tryExec('git', ['-C', REPO, 'status', '--porcelain', '--', '.', ':(exclude)docs/benchmarks']) ?? '') !== '',
      command: `pnpm bench ${process.argv.slice(2).join(' ')}`.trim(),
      node: process.version,
      pnpm: tryExec('pnpm', ['--version']) ?? 'unknown',
      size: o.size,
      perSide: o.perSide,
      seed: o.seed,
      totalRows,
      workers: o.workers,
      concurrency: o.concurrency,
      workerEnv,
      database: redactUrl(o.databaseUrl),
      postgresMode: o.pgContainer ? `docker container ${o.pgContainer}` : 'not docker (or unknown)',
      complete: false,
      loadAvg: { start: loadavg()[0]!, end: null },
    },
    hardware: null,
    dataset: null,
    import: null,
    run: null,
    passes: [],
    jobs: [],
    finalizeSteps: null,
    memory: null,
    db: null,
    counts: null,
    checks: {},
    explain: [],
    accuracy: null,
    budgets: null,
  };
  const save = async (): Promise<void> => {
    await writeFile(join(o.outDir, `${base}.json`), JSON.stringify(r, null, 2) + '\n');
    await writeFile(join(o.outDir, `${base}.md`), renderMarkdown(r));
  };

  // 1. dataset (deterministic: reused when the same seed/total was generated before)
  const dir = join(BENCH_DIR, '.bench-data', `${sizeKey}-seed${o.seed}`);
  const metaPath = join(dir, 'meta.json');
  let ds: { ledgerRows: number; bankRows: number; counts: Record<string, number>; genSeconds: number } | null = null;
  if (existsSync(metaPath)) {
    const m = JSON.parse(await readFile(metaPath, 'utf8'));
    if (m.total === totalRows && m.seed === o.seed) ds = m;
  }
  const reused = ds !== null;
  if (!ds) {
    log(`generating ${totalRows} rows into ${dir}`);
    const t0 = performance.now();
    const g = await generateDataset({ seed: o.seed, total: totalRows, mix: defaultMix }, dir);
    ds = { ledgerRows: g.ledgerRows, bankRows: g.bankRows, counts: g.counts, genSeconds: (performance.now() - t0) / 1000 };
    await writeFile(metaPath, JSON.stringify({ ...ds, seed: o.seed, total: totalRows }));
  }
  r.dataset = { dir: relative(REPO, dir), reused, genSeconds: reused ? null : ds.genSeconds, ledgerRows: ds.ledgerRows, bankRows: ds.bankRows, counts: ds.counts };

  // 2. fresh database on the server under test
  const admin = new pg.Pool({ connectionString: o.databaseUrl, max: 1 });
  const dbName = `bench_${sizeKey.replace(/-/g, '_')}_${Date.now()}`;
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(o.databaseUrl);
  u.pathname = `/${dbName}`;
  const dbUrl = u.toString();
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
  let exitCode = 0;
  let stopped = false;
  const onSignal = (code: number) => (): void => {
    if (signalled !== null) process.exit(code); // second signal: give up at once
    signalled = code;
    log(`signal received: stopping workers${o.keepDb ? '' : `, dropping ${dbName}`}`);
    void signalCleanup({
      stopSamplers: () => {
        stopped = true;
      },
      stopWorkers: () => stopAllWorkers(5_000),
      dropDb: async () => {
        if (o.keepDb) return;
        const c = new pg.Client({ connectionString: o.databaseUrl });
        await c.connect();
        try {
          await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        } finally {
          await c.end().catch(() => {});
        }
      },
    }).finally(() => process.exit(code));
  };
  process.on('SIGINT', onSignal(130));
  process.on('SIGTERM', onSignal(143));
  try {
    await runMigrations(pool);
    r.hardware = await captureHardware(pool, o.pgContainer);
    await save();
    log(`database ${dbName} ready; ${o.workers} worker(s) x ${o.concurrency}`);

    // 3. samplers: jobs + WAL (250 ms), RSS per process (500 ms), Postgres memory
    const firstRunning = new Map<string, number>();
    const firstDone = new Map<string, number>();
    const jobInfo = new Map<string, { kind: string; importId?: string }>();
    let runningKinds = new Set<string>();
    const wal: { t: number; b: number }[] = [];
    const sampler = new pg.Pool({ connectionString: dbUrl, max: 1 });
    sampler.on('error', () => {});
    const jobLoop = (async () => {
      while (!stopped) {
        try {
          const { rows } = await sampler.query(
            `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::float8 AS wal,
                    (SELECT coalesce(json_agg(json_build_object('id', id::text, 'kind', kind, 'status', status, 'importId', params->>'importId')), '[]') FROM jobs) AS jobs`,
          );
          const t = Date.now();
          wal.push({ t, b: rows[0].wal });
          const kinds = new Set<string>();
          for (const j of rows[0].jobs as { id: string; kind: string; status: string; importId: string | null }[]) {
            jobInfo.set(j.id, { kind: j.kind, importId: j.importId ?? undefined });
            if (j.status === 'running') kinds.add(j.kind);
            if (j.status !== 'queued' && !firstRunning.has(j.id)) firstRunning.set(j.id, t);
            if ((j.status === 'done' || j.status === 'failed') && !firstDone.has(j.id)) firstDone.set(j.id, t);
          }
          runningKinds = kinds;
        } catch {
          /* database not ready or dropping: keep sampling */
        }
        await sleep(250);
      }
    })();
    const pids: number[] = [];
    const mem = new Map<string, ProcessMemory>();
    const note = (role: string, pid: number, mb: number): void => {
      let p = mem.get(`${role}:${pid}`);
      if (!p) mem.set(`${role}:${pid}`, (p = { role, pid, peakRssMb: 0, peakByKind: {} }));
      p.peakRssMb = Math.max(p.peakRssMb, mb);
      for (const k of runningKinds) p.peakByKind[k] = Math.max(p.peakByKind[k] ?? 0, mb);
    };
    let samples = 0;
    const rssLoop = (async () => {
      while (!stopped) {
        note('harness', process.pid, process.memoryUsage().rss / 2 ** 20);
        if (pids.length) {
          try {
            const { stdout } = await exec('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')]);
            for (const line of stdout.trim().split('\n')) {
              const [pid, rss] = line.trim().split(/\s+/).map(Number);
              if (pid && rss) note(`worker ${pids.indexOf(pid) + 1}`, pid, rss / 1024);
            }
          } catch {
            /* a worker exited between two samples */
          }
        }
        samples++;
        await sleep(500);
      }
    })();
    let pgPeak: number | null = null;
    const pgLoop = (async () => {
      while (!stopped && o.pgContainer) {
        try {
          const { stdout } = await exec('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', o.pgContainer]);
          const mb = parseDockerMem(stdout);
          if (mb !== null) pgPeak = Math.max(pgPeak ?? 0, mb);
        } catch {
          /* docker unavailable */
        }
        await sleep(500);
      }
    })();

    // 4. the product path
    const timings: JobTiming[] = [];
    let finalizeLog: Record<string, unknown> | null = null;
    // pass-3 counters from its `pass3 done` log lines (each one is an anomaly of type 'ambiguous', details.reason tells which)
    const p3Counts = { ambiguous: 0, oversizedBlocks: 0, oversizedGroups: 0 };
    const t0 = Date.now();
    let res;
    try {
      res = await runPipeline({
        dbUrl,
        datasetDir: dir,
        workers: o.workers,
        workerEnv,
        timeoutMs: 45 * 60_000,
        snapshot: false,
        onSpawn: (pid) => {
          pids.push(pid);
          log(`worker spawned pid ${pid}`);
        },
        onLog: (l) => {
          const msg = String(l.msg ?? '');
          const mm = /^(pass1|pass2|pass3|finalize) done$/.exec(msg);
          // finalize logs its step times in `ms` (object) and the job total in `totalMs`
          const ms = mm?.[1] === 'finalize' ? l.totalMs : l.ms;
          if (mm && typeof ms === 'number' && typeof l.time === 'number') {
            timings.push({ kind: mm[1]!, jobId: String(l.jobId), end: l.time, ms });
            if (mm[1] === 'finalize') finalizeLog = l;
            if (mm[1] === 'pass3') for (const k of Object.keys(p3Counts) as (keyof typeof p3Counts)[]) p3Counts[k] += Number(l[k] ?? 0);
          }
          if (msg === 'import done' || msg === 'finalize done') log(`${msg} job ${String(l.jobId)}`);
        },
      });
    } finally {
      stopped = true;
      await Promise.all([jobLoop, rssLoop, pgLoop]);
      await sampler.end().catch(() => {});
    }
    const totalWallMs = res.wallMs;
    r.meta.loadAvg.end = loadavg()[0]!;
    log(`run ${res.runStatus} in ${(totalWallMs / 1000).toFixed(1)} s`);
    const campaignId = res.campaignId;

    // import per side (harness job sampler: first poll running -> first poll done)
    const sides = await pool.query(`SELECT id::text, side FROM imports WHERE campaign_id = $1`, [campaignId]);
    const txCounts = await pool.query(`SELECT side, count(*)::int AS n FROM transactions WHERE campaign_id = $1 GROUP BY side`, [campaignId]);
    const nBySide = Object.fromEntries(txCounts.rows.map((x) => [x.side, x.n]));
    const perSide = [];
    let impStart = Infinity;
    let impEnd = 0;
    for (const [id, info] of jobInfo) {
      if (info.kind !== 'import') continue;
      const side = sides.rows.find((s) => s.id === info.importId)?.side ?? '?';
      const a = firstRunning.get(id) ?? t0;
      const b = firstDone.get(id) ?? a;
      impStart = Math.min(impStart, a);
      impEnd = Math.max(impEnd, b);
      perSide.push({ side, rows: nBySide[side] ?? 0, ms: b - a, rowsPerSec: Math.round((nBySide[side] ?? 0) / Math.max(0.001, (b - a) / 1000)) });
    }
    const imported = (nBySide.ledger ?? 0) + (nBySide.bank ?? 0);
    const impWall = impEnd - Math.min(impStart, t0);
    r.import = { wallMs: impWall, perSide, overallRowsPerSec: Math.round(imported / Math.max(0.001, impWall / 1000)) };
    r.run = {
      status: res.runStatus,
      startRunMs: res.timeline.startRunMs,
      runWallMs: res.timeline.end !== null && res.timeline.runStartedAt !== null ? res.timeline.end - res.timeline.runStartedAt + (res.timeline.startRunMs ?? 0) : totalWallMs,
      totalWallMs,
      jobFailed: res.logs.jobFailed,
      leaseLost: res.logs.leaseLost,
    };

    const resolved = await pool.query(
      `SELECT m.pass, count(DISTINCT m.id)::int AS matches, count(*)::int AS rows
       FROM matches m JOIN match_items mi ON mi.match_id = m.id AND mi.active
       WHERE m.campaign_id = $1 AND m.status IN ('auto', 'proposed', 'validated') GROUP BY m.pass`,
      [campaignId],
    );
    const resolvedBy: Record<string, { rows: number; matches: number | null }> = {};
    for (const x of resolved.rows) resolvedBy[`pass${x.pass}`] = { rows: x.rows, matches: x.matches };
    const finJob = timings.find((t) => t.kind === 'finalize')?.jobId ?? null;
    const orphanRows = await pool.query(`SELECT count(*)::int AS n FROM anomalies WHERE job_id = $1 AND type IN ('orphan_ledger', 'orphan_bank')`, [finJob]);
    resolvedBy.finalize = { rows: orphanRows.rows[0].n, matches: null };
    const walAt = (t: number): number | null => {
      if (!wal.length) return null;
      let best = wal[0]!;
      for (const w of wal) if (Math.abs(w.t - t) < Math.abs(best.t - t)) best = w;
      return best.b;
    };
    r.passes = summarizePasses(timings, resolvedBy, walAt);
    r.jobs = timings.map((t) => ({ ...t, start: t.end - t.ms }));
    const fl = finalizeLog as Record<string, unknown> | null;
    r.finalizeSteps = fl ? { ...(fl.ms as Record<string, number>), totalMs: Number(fl.totalMs) } : null;
    r.memory = {
      processes: [...mem.values()].sort((a, b) => a.role.localeCompare(b.role)),
      postgresPeakMb: pgPeak,
      postgresSource: o.pgContainer ? `docker stats MemUsage of ${o.pgContainer} (container cgroup: backends + shared buffers + page cache charged to it)` : 'not measured (not Docker)',
      samples,
    };
    const mbp = await pool.query(`SELECT pass::text || ':' || status AS k, count(*)::int AS n FROM matches WHERE campaign_id = $1 GROUP BY 1 ORDER BY 1`, [campaignId]);
    const abt = await pool.query(`SELECT type, count(*)::int AS n FROM anomalies WHERE campaign_id = $1 GROUP BY 1 ORDER BY 1`, [campaignId]);
    r.counts = {
      matchesByPassStatus: Object.fromEntries(mbp.rows.map((x) => [`pass${x.k}`, x.n])),
      anomaliesByType: Object.fromEntries(abt.rows.map((x) => [x.type, x.n])),
    };
    await save();

    // 5. database size
    const dbs = await pool.query(`SELECT pg_database_size(current_database())::float8 AS b`);
    const rel = await pool.query(
      `SELECT c.relname AS name, CASE c.relkind WHEN 'i' THEN 'index' ELSE 'table' END AS kind,
              coalesce(t.relname, c.relname) AS tbl,
              (CASE c.relkind WHEN 'i' THEN pg_relation_size(c.oid) ELSE pg_table_size(c.oid) END)::float8 AS bytes
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_index i ON i.indexrelid = c.oid LEFT JOIN pg_class t ON t.oid = i.indrelid
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'i') ORDER BY bytes DESC`,
    );
    r.db = { databaseBytes: dbs.rows[0].b, transactions: imported, relations: rel.rows.map((x) => ({ name: x.name, kind: x.kind, table: x.tbl, bytes: x.bytes })) };
    await save();

    // 6. accuracy
    log('evaluating accuracy');
    r.accuracy = await evaluateAccuracy(pool, campaignId, join(dir, 'truth.csv'));
    await save();

    // 7. hot query plans, after the run, real parameters. Pass jobs are REPLAYED inside a transaction
    // that is rolled back: delete the job's own matches (as the job does), then EXPLAIN its statement.
    log('EXPLAIN of the hot queries');
    const sqlMod = await import(new URL('sql.ts', WORKER_PASSES).href);
    const p1 = await import(new URL('pass1.ts', WORKER_PASSES).href);
    const p2 = await import(new URL('pass2.ts', WORKER_PASSES).href);
    const p3 = await import(new URL('pass3.ts', WORKER_PASSES).href);
    const fin = await import(new URL('finalize.ts', WORKER_PASSES).href);
    const { parseRuleSet } = await import('@reconcile/core');
    const runRow = await pool.query(`SELECT rule_snapshot FROM campaign_runs WHERE id = $1`, [res.runId]);
    const rules = parseRuleSet(runRow.rows[0].rule_snapshot);
    const slowest = (kind: string): JobTiming | undefined => timings.filter((t) => t.kind === kind).sort((a, b) => b.ms - a.ms)[0];
    const jobRow = async (id: string): Promise<{ id: string; campaignId: string; runId: string; params: Record<string, unknown> }> => {
      const j = await pool.query(`SELECT id::text, campaign_id::text, run_id::text, params FROM jobs WHERE id = $1`, [id]);
      return { id: j.rows[0].id, campaignId: j.rows[0].campaign_id, runId: j.rows[0].run_id, params: j.rows[0].params };
    };
    const inRollback = async (fn: (c: pg.PoolClient) => Promise<void>): Promise<void> => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const s of sqlMod.PASS_SETTINGS as string[]) await c.query(s);
        await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        c.release();
      }
    };
    const add = (name: string, note: string, e: { plan: string; ms: number | null }): void => {
      r.explain.push({ name, note, executionMs: e.ms, plan: e.plan } satisfies Explain);
    };
    const months = await explain(pool, `SELECT DISTINCT to_char(date_trunc('month', booked_on), 'YYYY-MM-DD') AS month FROM transactions WHERE campaign_id = $1 ORDER BY 1`, [campaignId]);
    add('startRun months DISTINCT', 'The months query of startRunIn (inside the run-start transaction).', months);
    r.checks['months DISTINCT query at startRun (EXPLAIN ANALYZE after the run)'] = months.ms === null ? null : `${months.ms.toFixed(0)} ms`;
    const j1 = slowest('pass1');
    if (j1) {
      const job = await jobRow(j1.jobId);
      await inRollback(async (c) => {
        await c.query(`DELETE FROM matches WHERE job_id = $1 AND status = 'auto'`, [job.id]);
        add(`pass 1 bucket ${String(job.params.bucket)} (slowest pass-1 job, ${j1.ms} ms in the run)`, 'Replay of the job statement (PASS1_SQL) in a rolled-back transaction after deleting its own auto matches; rows matched by later passes stay excluded.', await explain(c, p1.PASS1_SQL, [job.campaignId, job.params.bucket, job.runId, job.id]));
      });
    }
    const j2 = slowest('pass2');
    if (j2) {
      const job = await jobRow(j2.jobId);
      await inRollback(async (c) => {
        await c.query(`DELETE FROM matches WHERE job_id = $1 AND status = 'auto'`, [job.id]);
        add(`pass 2 month ${String(job.params.month)} (slowest pass-2 job, ${j2.ms} ms in the run)`, 'Replay of PASS2_SQL as above.', await explain(c, p2.PASS2_SQL, p2.pass2Params(job, rules)));
      });
    }
    const j3 = slowest('pass3');
    if (j3) {
      const job = await jobRow(j3.jobId);
      const month = String(job.params.month);
      await inRollback(async (c) => {
        await c.query(`DELETE FROM matches WHERE job_id = $1 AND status IN ('auto', 'proposed')`, [job.id]);
        add(`pass 3 ledger cursor, month ${month} (slowest pass-3 job, ${j3.ms} ms in the run)`, 'LEDGER_CURSOR_SQL run to completion (the job FETCHes it 1000 rows at a time), after deleting the job\'s own matches.', await explain(c, p3.LEDGER_CURSOR_SQL, [job.campaignId, month]));
        const d = new Date(`${month}T00:00:00Z`);
        const day = (n: number): string => new Date(d.getTime() + n * 86_400_000).toISOString().slice(0, 10);
        const w = rules.passes.fuzzy.dateWindowDays;
        add(`pass 3 bank window EUR ${day(14 - w)}..${day(14 + w)}`, `BANK_WINDOW_SQL over one full 2w+1 = ${2 * w + 1}-day window (the job reads it incrementally, a day at a time after the first window).`, await explain(c, p3.BANK_WINDOW_SQL, [job.campaignId, 'EUR', day(14 - w), day(14 + w)]));
      });
    }
    if (finJob) {
      const job = await jobRow(finJob);
      await inRollback(async (c) => {
        await c.query(`DELETE FROM anomalies WHERE job_id = $1 AND type <> 'ambiguous' AND status = 'open'`, [job.id]);
        add('finalize residue', 'RESIDUE_SQL (CREATE TEMP TABLE AS), planner guard on, as in the job.', await explain(c, fin.RESIDUE_SQL, [job.campaignId]));
        await c.query('SET LOCAL enable_seqscan = on');
        await c.query('ANALYZE finalize_residue');
        add('finalize duplicate copies', 'DUPLICATES_TEMP_SQL.', await explain(c, fin.DUPLICATES_TEMP_SQL, [job.campaignId]));
        await c.query('ANALYZE finalize_dup');
        const orphans = await explain(c, fin.ORPHANS_SQL, [job.campaignId, job.runId, job.id]);
        add('finalize orphan detection + insert', 'ORPHANS_SQL replayed after deleting the job\'s anomalies (FK trigger time is listed by EXPLAIN ANALYZE).', orphans);
        const trig = [...orphans.plan.matchAll(/Trigger for constraint (\S+): time=([\d.]+) calls=(\d+)/g)].map((m) => `${m[1]} ${Number(m[2]).toFixed(0)} ms / ${m[3]} calls`);
        r.checks['finalize orphans insert: FK trigger time (replay)'] = trig.length ? `${trig.join('; ')} of ${orphans.ms?.toFixed(0)} ms` : 'no trigger line';
      });
    }
    // API read models: run each through a proxy that EXPLAINs every statement it issues.
    const apiExplain = async (name: string, fn: (db: pg.Pool) => Promise<unknown>): Promise<void> => {
      const plans: { plan: string; ms: number | null }[] = [];
      const proxy = {
        query: async (text: string, params?: unknown[]) => {
          plans.push(await explain(pool, text, params ?? []));
          return pool.query(text, params);
        },
      } as unknown as pg.Pool;
      await fn(proxy);
      const total = plans.reduce((a, p) => a + (p.ms ?? 0), 0);
      add(name, `${plans.length} statement(s); time = sum of their execution times.`, { plan: plans.map((p) => p.plan).join('\n----\n'), ms: total });
    };
    await apiExplain('API transactions page (unfiltered, first page of 100)', (db) => transactionsPage(db, campaignId, { limit: 101 }));
    await apiExplain('API transactions page (side=bank, matched=false)', (db) => transactionsPage(db, campaignId, { side: 'bank', matched: false, limit: 101 }));
    await apiExplain('API matches page (first page of 100)', (db) => matchesPage(db, campaignId, { limit: 101 }));
    await apiExplain('API matches page (status=proposed)', (db) => matchesPage(db, campaignId, { status: 'proposed', limit: 101 }));
    await apiExplain('API anomalies page (type=orphan_bank)', (db) => anomaliesPage(db, campaignId, { type: 'orphan_bank', limit: 101 }));
    await apiExplain('API report (getReport)', (db) => getReport(db, campaignId));
    await save();

    // 8. deferred checks
    const ta = performance.now();
    await pool.query('ANALYZE transactions');
    const analyzeMs = performance.now() - ta;
    const p3mem = Math.max(0, ...[...mem.values()].filter((p) => p.role.startsWith('worker')).map((p) => p.peakByKind.pass3 ?? 0));
    const fin2 = r.passes.find((p) => p.kind === 'finalize');
    const c = ds.counts;
    Object.assign(r.checks, {
      'startRun call (product ANALYZE transactions + months + plan + enqueue)': r.run.startRunMs === null ? null : `${r.run.startRunMs} ms`,
      'ANALYZE transactions alone (re-run after the run, whole table)': `${analyzeMs.toFixed(0)} ms`,
      'finalize: job duration': fin2 ? `${fin2.maxJobMs} ms` : null,
      'finalize: anomalies inserted in its transaction (excl. pass-3 ambiguous)': finJob
        ? (await pool.query(`SELECT count(*)::int AS n FROM anomalies WHERE job_id = $1`, [finJob])).rows[0].n
        : null,
      'finalize: WAL written during its window': fin2?.walBytes === null || !fin2 ? null : `${(fin2.walBytes / 2 ** 20).toFixed(0)} MB`,
      'pass 3: peak worker RSS while pass-3 jobs ran (vs 200 MB test bound)': p3mem ? `${p3mem.toFixed(0)} MB` : null,
      'import throughput with all indexes present (overall)': `${r.import.overallRowsPerSec} rows/s`,
      'pass 3: anomalies of type ambiguous by cause: near-tie ambiguity / oversized_block (> maxBlockSize candidates) / oversized_group (sum of pass-3 job logs)': `${p3Counts.ambiguous} / ${p3Counts.oversizedBlocks} / ${p3Counts.oversizedGroups}`,
      'duplicate anomalies vs truth duplicate copies': `${r.counts.anomaliesByType.duplicate ?? 0} flagged / ${Math.round((c.duplicate ?? 0) / 3)} truth copies`,
      'orphan anomalies vs truth orphan rows': `ledger ${r.counts.anomaliesByType.orphan_ledger ?? 0} / ${c.orphanLedger ?? 0}, bank ${r.counts.anomaliesByType.orphan_bank ?? 0} / ${c.orphanBank ?? 0} (extras = rows the engine leaves unmatched by design: ambiguous units, missed fuzzyLabel)`,
    });

    // 9. budgets
    const budgets: Budgets = JSON.parse(await readFile(join(BENCH_DIR, 'budgets.json'), 'utf8'));
    const rows = checkBudgets(budgetMetrics(r), budgets, sizeKey);
    r.budgets = { sizeKey, rows };
    r.meta.complete = true;
    await save();
    log(`report: ${join(o.outDir, base)}.md`);
    if (res.runStatus !== 'completed') exitCode = 1;
    if (o.assertBudgets) {
      if (!rows) {
        console.error(`--assert-budgets: no budget for size ${sizeKey} in packages/bench/budgets.json`);
        exitCode = 1;
      } else {
        console.log(formatBudgetTable(rows));
        if (rows.some((x) => !x.ok)) {
          console.error('budget violation(s): see the FAIL rows above');
          exitCode = 1;
        }
      }
    }
  } finally {
    await pool.end().catch(() => {});
    if (!o.keepDb) await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch((e) => console.error(`drop failed: ${String(e)}`));
    else log(`kept database ${dbName}`);
    await admin.end().catch(() => {});
  }
  if (signalled === null) process.exit(exitCode); // else the signal handler exits once cleaned up
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    // after a signal, errors of the interrupted run (e.g. a stopped worker) are expected: the handler exits
    if (signalled !== null) return;
    console.error(e instanceof Error ? (e.stack ?? e.message) : e);
    process.exit(1);
  });
}
