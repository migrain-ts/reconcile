import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runMigrations } from '@reconcile/db';
import pg from 'pg';
import { BENCH_WORKER_ENV, DEFAULT_DB_URL, benchTotal, redactUrl, type BenchOptions } from './benchmark.js';
import { KillNotFiredError, POST_COMMIT_HOOK_ENV, runChaos, runPipeline, stopAllWorkers, type PipelineResult, type Timeline } from './chaos.js';
import { defaultMix, generateDataset } from './generate.js';
import { tryExec } from './hardware.js';
import { mdTable } from './report.js';

/**
 * `pnpm chaos-bench --size 10m [--point pass3] [--point pass1-post-commit] [--workers 4] [--attempts 3]
 *  [--database-url URL] [--out-dir DIR] [--tag T]`
 *
 * runChaos at benchmark scale (Task 23): one uninterrupted reference run with N real worker processes
 * (benchmark worker env), its result reduced to a digest snapshot (chaos.ts: sha256 of the sorted
 * match and anomaly lines, streamed by Postgres) and its database dropped; then, per kill point, a
 * chaos run on a fresh database where one worker is SIGKILLed (`kill -9`) inside the target window
 * and a replacement starts; the replacement reclaims the dead worker's jobs once their 60 s lease
 * expires. Compared by digest. A kill that missed the window is retried (up to --attempts) at the
 * midpoint of the window that run observed; every attempt is reported.
 *
 * Points: `pass3` = midpoint of the reference pass-3 window, no test hook (product timing).
 * `pass1-post-commit` = a pass-1 job killed after its COMMIT and before complete(): needs the
 * test-only hook (RECONCILE_TEST_POST_COMMIT_DELAY_MS, NODE_ENV=test) holding every job 3 s in that
 * window, else the window is a few ms wide.
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const BENCH_DIR = fileURLToPath(new URL('../', import.meta.url));
const POINTS = ['pass3', 'pass1-post-commit'] as const;
type Point = (typeof POINTS)[number];

const log = (msg: string): void => console.log(`[chaos-bench ${new Date().toISOString().slice(11, 19)}] ${msg}`);
const midpoint = (t: Timeline, phase: string): number | null => {
  const w = t.phases[phase];
  return w && w.start !== null && w.end !== null ? Math.round((w.start + w.end) / 2) : null;
};

interface Attempt {
  killAfterMs: number;
  loadAvg: { start: number; end: number };
  outcome: 'kill-not-fired' | 'missed-window' | 'hit';
  identical: boolean | null;
  diff: Record<string, unknown> | null;
  chaos: Omit<PipelineResult, 'snapshot'> | null;
  snapshot: PipelineResult['snapshot'] | null;
  note: string | null;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      size: { type: 'string', default: '10m' },
      point: { type: 'string', multiple: true },
      workers: { type: 'string', default: '4' },
      attempts: { type: 'string', default: '3' },
      seed: { type: 'string', default: '1' },
      'database-url': { type: 'string' },
      'out-dir': { type: 'string' },
      tag: { type: 'string' },
    },
    strict: true,
  });
  const size = values.size!.toLowerCase() as BenchOptions['size'];
  const total = benchTotal(size, false);
  if (!Number.isFinite(total)) throw new Error(`invalid --size "${values.size}"`);
  const points = (values.point ?? ['pass3']) as Point[];
  for (const p of points) if (!POINTS.includes(p)) throw new Error(`invalid --point ${p} (expected ${POINTS.join(', ')})`);
  const workers = Number(values.workers);
  const attempts = Number(values.attempts);
  const seed = Number(values.seed);
  if (values.tag !== undefined && !/^[\w-]+$/.test(values.tag)) throw new Error(`invalid --tag "${values.tag}"`);
  const url = values['database-url'] ?? DEFAULT_DB_URL;
  const outDir = values['out-dir'] ? resolve(process.env.INIT_CWD ?? process.cwd(), values['out-dir']) : join(REPO, 'docs/benchmarks');
  const base = `${new Date().toISOString().slice(0, 10)}-${size}-chaos${values.tag ? `-${values.tag}` : ''}`;
  await mkdir(outDir, { recursive: true });

  const dir = join(BENCH_DIR, '.bench-data', `${size}-seed${seed}`);
  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? JSON.parse(await readFile(metaPath, 'utf8')) : null;
  if (!meta || meta.total !== total || meta.seed !== seed) {
    log(`generating ${total} rows into ${dir}`);
    const g = await generateDataset({ seed, total, mix: defaultMix }, dir);
    await writeFile(metaPath, JSON.stringify({ ledgerRows: g.ledgerRows, bankRows: g.bankRows, counts: g.counts, seed, total }));
  }

  const admin = new pg.Pool({ connectionString: url, max: 1 });
  const live = new Set<string>();
  const freshDb = async (role: string): Promise<string> => {
    const name = `bench_chaos_${role}_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${name}`);
    live.add(name);
    const u = new URL(url);
    u.pathname = `/${name}`;
    const p = new pg.Pool({ connectionString: u.toString(), max: 1 });
    await runMigrations(p);
    await p.end();
    return name;
  };
  const dbUrl = (name: string): string => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const drop = async (name: string): Promise<void> => {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    live.delete(name);
  };
  let signalled = false;
  const onSignal = (code: number) => (): void => {
    if (signalled) process.exit(code);
    signalled = true;
    log('signal: stopping workers, dropping databases');
    void stopAllWorkers(5_000)
      .then(() => Promise.all([...live].map((n) => drop(n).catch(() => {}))))
      .finally(() => process.exit(code));
  };
  process.on('SIGINT', onSignal(130));
  process.on('SIGTERM', onSignal(143));

  const out: Record<string, unknown> = {
    meta: {
      date: new Date().toISOString(),
      gitSha: tryExec('git', ['-C', REPO, 'rev-parse', 'HEAD']) ?? 'unknown',
      gitDirty: (tryExec('git', ['-C', REPO, 'status', '--porcelain', '--', '.', ':(exclude)docs/benchmarks']) ?? '') !== '',
      command: `pnpm chaos-bench ${process.argv.slice(2).join(' ')}`.trim(),
      size,
      totalRows: total,
      seed,
      workers,
      workerEnv: BENCH_WORKER_ENV,
      database: redactUrl(url),
      node: process.version,
    },
    reference: null,
    points: {} as Record<string, Attempt[]>,
  };
  const save = async (): Promise<void> => {
    await writeFile(join(outDir, `${base}.json`), JSON.stringify(out, null, 2) + '\n');
    await writeFile(join(outDir, `${base}.md`), render(out));
  };
  let exitCode = 0;
  try {
    // 1. reference: uninterrupted, digest snapshot, then its database is dropped (disk)
    const refDb = await freshDb('ref');
    log(`reference run on ${refDb} (${workers} workers)`);
    const l0 = loadavg()[0]!;
    const reference = await runPipeline({ dbUrl: dbUrl(refDb), datasetDir: dir, workers, workerEnv: BENCH_WORKER_ENV, timeoutMs: 40 * 60_000, snapshot: 'digest' });
    const { snapshot: refSnap, ...refRest } = reference;
    out.reference = { ...refRest, snapshot: refSnap, loadAvg: { start: l0, end: loadavg()[0]! } };
    await drop(refDb);
    await save();
    log(`reference ${reference.runStatus} in ${(reference.wallMs / 1000).toFixed(0)} s; digests ${refSnap.matches[0]} / ${refSnap.anomalies[0]}`);
    if (reference.runStatus !== 'completed') throw new Error(`reference run ${reference.runStatus}`);

    // 2. one chaos run per kill point (retried when the kill missed its window)
    for (const point of points) {
      const phase = point === 'pass3' ? 'pass3' : 'pass1';
      const env = point === 'pass3' ? BENCH_WORKER_ENV : { ...BENCH_WORKER_ENV, ...POST_COMMIT_HOOK_ENV, RECONCILE_TEST_POST_COMMIT_DELAY_MS: '3000' };
      const p1 = reference.timeline.phases.pass1!;
      let killAfterMs = point === 'pass3' ? midpoint(reference.timeline, 'pass3')! : p1.start! + Math.round((p1.end! - p1.start!) / 3);
      const list: Attempt[] = [];
      (out.points as Record<string, Attempt[]>)[point] = list;
      for (let a = 1; a <= attempts; a++) {
        const db = await freshDb('run');
        log(`${point} attempt ${a}: kill at ${killAfterMs} ms on ${db}`);
        const la = loadavg()[0]!;
        try {
          const r = await runChaos({ datasetDir: dir, killAfterMs, chaosDbUrl: dbUrl(db), reference, workerEnv: env, workers, digest: true, timeoutMs: 40 * 60_000 });
          const { snapshot: snap, ...rest } = r.chaos;
          const k = r.chaos.kill!;
          const hit = point === 'pass3' ? k.runningJobs.some((j) => j.kind === 'pass3') : k.runningJobs.some((j) => j.kind === 'pass1' && j.committedMatches > 0);
          list.push({ killAfterMs, loadAvg: { start: la, end: loadavg()[0]! }, outcome: hit ? 'hit' : 'missed-window', identical: r.identical, diff: r.diff, chaos: rest, snapshot: snap, note: null });
          log(`${point} attempt ${a}: ${hit ? 'hit' : 'missed'}, identical ${r.identical}, run ${r.chaos.runStatus}, held ${JSON.stringify(k.runningJobs)}`);
          if (!r.identical || r.chaos.runStatus !== 'completed') exitCode = 1;
          if (hit) break;
          killAfterMs = midpoint(r.chaos.timeline, phase) ?? killAfterMs;
        } catch (e) {
          if (!(e instanceof KillNotFiredError)) throw e;
          list.push({ killAfterMs, loadAvg: { start: la, end: loadavg()[0]! }, outcome: 'kill-not-fired', identical: null, diff: null, chaos: null, snapshot: null, note: e.message });
          killAfterMs = midpoint(e.timeline, phase) ?? killAfterMs;
        } finally {
          await drop(db);
          await save();
        }
      }
      if (!list.some((x) => x.outcome === 'hit')) exitCode = 1;
    }
  } finally {
    for (const n of [...live]) await drop(n).catch((e) => console.error(`drop ${n} failed: ${String(e)}`));
    await admin.end().catch(() => {});
  }
  await save();
  log(`report: ${join(outDir, base)}.md`);
  if (!signalled) process.exit(exitCode);
}

function render(o: Record<string, unknown>): string {
  const m = o.meta as Record<string, unknown>;
  const ref = o.reference as (Omit<PipelineResult, 'snapshot'> & { snapshot: PipelineResult['snapshot']; loadAvg: { start: number; end: number } }) | null;
  const s: string[] = [`# Chaos ${String(m.size)} — ${String(m.date)}`, '', mdTable(['field', 'value'], [
    ['command', `\`${String(m.command)}\``],
    ['git SHA', `${String(m.gitSha)}${m.gitDirty ? ' (working tree dirty)' : ''}`],
    ['dataset', `seed ${String(m.seed)}, ${String(m.totalRows)} rows total (both sides)`],
    ['workers', `${String(m.workers)} processes, env ${Object.entries(m.workerEnv as Record<string, string>).map(([k, v]) => `${k}=${v}`).join(' ')}`],
    ['database', String(m.database)],
  ])];
  if (ref) {
    s.push('', '## Reference run (uninterrupted)', '', mdTable(['field', 'value'], [
      ['status', ref.runStatus],
      ['wall time', `${(ref.wallMs / 1000).toFixed(0)} s`],
      ['host load average (1 min)', `${ref.loadAvg.start.toFixed(1)} -> ${ref.loadAvg.end.toFixed(1)}`],
      ['phases (ms after start)', Object.entries(ref.timeline.phases).map(([k, v]) => `${k} ${v.start}-${v.end}`).join(', ')],
      ['matches digest', ref.snapshot.matches[0] ?? ''],
      ['anomalies digest', ref.snapshot.anomalies[0] ?? ''],
      ['run_stats', JSON.stringify(ref.snapshot.stats)],
      ['counts', JSON.stringify(ref.snapshot.counts)],
    ]));
  }
  for (const [point, list] of Object.entries(o.points as Record<string, Attempt[]>)) {
    s.push('', `## Kill point ${point}`, '');
    list.forEach((a, i) => {
      s.push(`### Attempt ${i + 1}: ${a.outcome}${a.identical === null ? '' : `, identical = ${a.identical}`}`, '');
      const rows: string[][] = [
        ['kill after', `${a.killAfterMs} ms`],
        ['host load average (1 min)', `${a.loadAvg.start.toFixed(1)} -> ${a.loadAvg.end.toFixed(1)}`],
      ];
      if (a.chaos) {
        const k = a.chaos.kill!;
        rows.push(
          ['killed', `pid ${k.pid} at ${k.atMs} ms (exit signal ${k.signal ?? 'unknown'}), held ${k.runningJobs.map((j) => `${j.kind} job ${j.id} (attempt ${j.attempts}, committed matches ${j.committedMatches})`).join('; ') || 'no job'}`],
          ['killed jobs, final', a.chaos.recovery.killedJobsFinal.map((j) => `${j.kind} ${j.id} ${j.status} attempts ${j.attempts}`).join('; ') || '-'],
          ['run', `${a.chaos.runStatus} in ${(a.chaos.wallMs / 1000).toFixed(0)} s; job failed ${a.chaos.logs.jobFailed}, duplicate-key retries ${a.chaos.logs.duplicateKeyRetries}, lease lost ${a.chaos.logs.leaseLost}`],
          ['matches digest', a.snapshot?.matches[0] ?? ''],
          ['anomalies digest', a.snapshot?.anomalies[0] ?? ''],
          ['diff vs reference', a.diff && Object.keys(a.diff).length ? `\`${JSON.stringify(a.diff)}\`` : 'none'],
        );
      }
      if (a.note) rows.push(['note', a.note]);
      s.push(mdTable(['field', 'value'], rows), '');
    });
  }
  return s.join('\n') + '\n';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e instanceof Error ? (e.stack ?? e.message) : e);
    process.exit(1);
  });
}
