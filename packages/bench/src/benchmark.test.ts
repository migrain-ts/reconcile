import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { benchTotal, parseBenchArgs, parseDockerMem, redactUrl, signalCleanup, DEFAULT_CONTAINER, DEFAULT_DB_URL } from './benchmark.js';
import { readFileSync } from 'node:fs';
import { budgetMetrics, checkBudgets, formatBudgetTable, type BudgetMetrics, type Budgets } from './budgets.js';
import { parseContainerLimits, parseDiskutil, parseDockerInfo } from './hardware.js';
import { extrapolate, fmtBytes, fmtMs, renderMarkdown, summarizePasses, trimPlan, type BenchResult } from './report.js';

describe('benchmark CLI', () => {
  it('sizes are totals over both sides; --per-side is 2.1 x (both files >= size)', () => {
    expect(benchTotal('100k', false)).toBe(100_000);
    expect(benchTotal('1m', false)).toBe(1_000_000);
    expect(benchTotal('10m', false)).toBe(10_000_000);
    expect(benchTotal('10m', true)).toBe(21_000_000); // same as the generator CLI's 10m-per-side
    expect(benchTotal('1m', true)).toBe(2_100_000);
    // intermediate scaling sizes (Task 22b): 100k / 300k / 1m / 3m / 5m
    expect(benchTotal('300k', false)).toBe(300_000);
    expect(benchTotal('3m', false)).toBe(3_000_000);
    expect(benchTotal('5m', false)).toBe(5_000_000);
    expect(parseBenchArgs(['--size', '3M']).size).toBe('3m');
  });

  it('parses options with defaults and validates them', () => {
    const d = parseBenchArgs([]);
    expect(d).toMatchObject({ size: '100k', perSide: false, workers: 4, concurrency: 1, seed: 1, assertBudgets: false, keepDb: false, tag: null });
    expect(d.databaseUrl).toBe(DEFAULT_DB_URL);
    expect(d.pgContainer).toBe(DEFAULT_CONTAINER);
    const o = parseBenchArgs(['--size', '1M', '--per-side', '--workers', '3', '--concurrency', '4', '--seed', '7', '--assert-budgets', '--keep-db', '--tag', 'w3c4']);
    expect(o).toMatchObject({ size: '1m', perSide: true, workers: 3, concurrency: 4, seed: 7, assertBudgets: true, keepDb: true, tag: 'w3c4' });
    // another server is not assumed to be the Docker container, unless told
    expect(parseBenchArgs(['--database-url', 'postgres://u:p@h:5/x']).pgContainer).toBeNull();
    expect(parseBenchArgs(['--database-url', 'postgres://u:p@h:5/x', '--pg-container', 'c1']).pgContainer).toBe('c1');
    expect(() => parseBenchArgs(['--size', '7m'])).toThrow(/invalid --size/);
    expect(() => parseBenchArgs(['--workers', '0'])).toThrow(/--workers/);
    expect(() => parseBenchArgs(['--seed', '-1'])).toThrow();
    expect(() => parseBenchArgs(['--tag', '../x'])).toThrow(/--tag/);
    expect(() => parseBenchArgs(['--bogus'])).toThrow();
  });

  it('parses docker stats memory and redacts passwords', () => {
    expect(parseDockerMem('1.5GiB / 6.27GiB')).toBe(1536);
    expect(parseDockerMem('512MiB / 6.27GiB')).toBe(512);
    expect(parseDockerMem('2048KiB / 1GiB')).toBe(2);
    expect(parseDockerMem('--')).toBeNull();
    expect(redactUrl('postgres://reconcile:secret@127.0.0.1:55432/db')).toBe('postgres://reconcile:***@127.0.0.1:55432/db');
  });
});

describe('hardware parsers', () => {
  it('diskutil', () => {
    const text = '   Device / Media Name:      APPLE SSD AP1024R\n   Protocol:                 Apple Fabric\n   Solid State:              Yes\n';
    expect(parseDiskutil(text)).toBe('APPLE SSD AP1024R, Apple Fabric, SSD');
    expect(parseDiskutil('nothing')).toBeNull();
  });
  it('docker info and container limits', () => {
    expect(parseDockerInfo(JSON.stringify({ NCPU: 10, MemTotal: 6740389888, ServerVersion: '28.4.0', OperatingSystem: 'Docker Desktop' }))).toBe(
      'Docker Desktop 28.4.0 VM: 10 CPUs, 6.28 GiB',
    );
    expect(parseDockerInfo('not json')).toBeNull();
    expect(parseDockerInfo('{}')).toBeNull();
    expect(parseContainerLimits(JSON.stringify({ Memory: 0, NanoCpus: 0, ShmSize: 1073741824 }))).toBe(
      'container memory limit none (VM bound), cpus none (VM bound), shm 1024 MiB',
    );
    expect(parseContainerLimits(JSON.stringify({ Memory: 4 * 2 ** 30, NanoCpus: 4e9 }))).toBe('container memory limit 4.00 GiB, cpus 4');
  });
});

describe('report', () => {
  it('summarizes passes from job timings (window, sums, WAL delta)', () => {
    const wal = [
      { t: 1000, b: 0 },
      { t: 2000, b: 100 },
      { t: 5000, b: 900 },
    ];
    const walAt = (t: number): number => wal.reduce((best, w) => (Math.abs(w.t - t) < Math.abs(best.t - t) ? w : best)).b;
    const s = summarizePasses(
      [
        { kind: 'pass1', jobId: '1', end: 2000, ms: 900 },
        { kind: 'pass1', jobId: '2', end: 2100, ms: 300 },
        { kind: 'pass1', jobId: '3', end: 1900, ms: 100 },
        { kind: 'finalize', jobId: '9', end: 5000, ms: 2900 },
      ],
      { pass1: { rows: 10, matches: 5 }, finalize: { rows: 3, matches: null } },
      walAt,
    );
    expect(s).toEqual([
      { kind: 'pass1', jobs: 3, windowMs: 1000, sumJobMs: 1300, medianJobMs: 300, maxJobMs: 900, rowsResolved: 10, matches: 5, walBytes: 100 },
      { kind: 'finalize', jobs: 1, windowMs: 2900, sumJobMs: 2900, medianJobMs: 2900, maxJobMs: 2900, rowsResolved: 3, matches: null, walBytes: 800 },
    ]);
  });

  it('formats and trims', () => {
    expect(fmtBytes(512)).toBe('512 B');
    expect(fmtBytes(1536 * 1024)).toBe('1.5 MB');
    expect(fmtBytes(null)).toBe('not measured');
    expect(fmtMs(12)).toBe('12 ms');
    expect(fmtMs(12_345)).toBe('12.3 s');
    expect(fmtMs(185_000)).toBe('3 min 5 s');
    const plan = Array.from({ length: 100 }, (_, i) => (i === 80 ? '  ->  Index Only Scan using x' : `line ${i}`)).join('\n') + '\nExecution Time: 3.2 ms';
    const t = trimPlan(plan);
    expect(t).toContain('Index Only Scan using x');
    expect(t).toContain('Execution Time: 3.2 ms');
    expect(t).toContain('trimmed');
    expect(trimPlan('a\nb')).toBe('a\nb');
  });

  it('renders a partial report and a linear extrapolation', () => {
    const r: BenchResult = {
      meta: {
        date: '2026-11-25T00:00:00Z', gitSha: 'abc', gitDirty: false, command: 'pnpm bench --size 100k', node: 'v26', pnpm: '10', size: '100k',
        perSide: false, seed: 1, totalRows: 100_000, workers: 2, concurrency: 2, workerEnv: { A: '1' }, database: 'postgres://x', postgresMode: 'docker', complete: false, loadAvg: { start: 1, end: null },
      },
      hardware: null, dataset: null, import: null, run: null, passes: [], jobs: [], finalizeSteps: null, memory: null,
      db: { databaseBytes: 1000, transactions: 100, relations: [{ name: 'transactions', kind: 'table', table: 'transactions', bytes: 500 }] },
      counts: null, checks: { x: null }, explain: [], accuracy: null, budgets: null,
    };
    const md = renderMarkdown(r);
    expect(md).toContain('PARTIAL REPORT');
    expect(md).toContain('| x | not measured |');
    expect(md).toContain('Extrapolation (linear, not measured)');
    expect(extrapolate(r, 10_000)).toEqual({ dbBytes: 100_000, transactionsBytes: 50_000, wallMs: null });
  });

  it('prints no 10M extrapolation for a run that measured 10M rows or more', () => {
    const r: BenchResult = {
      meta: {
        date: '2026-11-25T00:00:00Z', gitSha: 'abc', gitDirty: false, command: 'pnpm bench --size 10m', node: 'v26', pnpm: '10', size: '10m',
        perSide: false, seed: 1, totalRows: 10_000_000, workers: 4, concurrency: 1, workerEnv: {}, database: 'postgres://x', postgresMode: 'docker', complete: true, loadAvg: { start: 1, end: 2 },
      },
      hardware: null, dataset: null, import: null, run: null, passes: [], jobs: [], finalizeSteps: null, memory: null,
      db: { databaseBytes: 7e9, transactions: 10_000_000, relations: [] },
      counts: null, checks: {}, explain: [], accuracy: null, budgets: null,
    };
    expect(renderMarkdown(r)).not.toContain('Extrapolation');
  });
});

describe('budgets', () => {
  const budgets: Budgets = {
    version: 1,
    hardwareProfile: {},
    workerRssCapMb: 300,
    sizes: { '1m': { maxTotalWallSeconds: 100, minImportRowsPerSec: 20_000, maxWorkerPeakRssMb: 250, minAutoPrecision: 0.99, minRecall: 0.98, maxAmbiguousAutoMatched: 0 } },
  };
  const good: BudgetMetrics = { totalWallSeconds: 80, importRowsPerSec: 30_000, workerPeakRssMb: 200, autoPrecision: 1, recall: 0.985, autoRecall: 0.8, ambiguousAutoMatched: 0 };

  it('passes when every measure is within its limit (limits inclusive)', () => {
    const rows = checkBudgets({ ...good, totalWallSeconds: 100 }, budgets, '1m')!;
    expect(rows.map((r) => r.name)).toEqual([
      'workerRssCapMb (all sizes)', 'maxTotalWallSeconds', 'minImportRowsPerSec', 'maxWorkerPeakRssMb', 'minAutoPrecision', 'minRecall', 'maxAmbiguousAutoMatched',
    ]);
    expect(rows.every((r) => r.ok)).toBe(true);
  });

  it('flags each violation and renders a FAIL table', () => {
    const rows = checkBudgets({ ...good, totalWallSeconds: 101, workerPeakRssMb: 320, autoPrecision: 0.98, ambiguousAutoMatched: 1 }, budgets, '1m')!;
    expect(rows.filter((r) => !r.ok).map((r) => r.name)).toEqual([
      'workerRssCapMb (all sizes)', 'maxTotalWallSeconds', 'maxWorkerPeakRssMb', 'minAutoPrecision', 'maxAmbiguousAutoMatched',
    ]);
    const t = formatBudgetTable(rows);
    expect(t).toContain('| maxTotalWallSeconds | <= 100 | 101 | FAIL |');
    expect(t).toContain('| minImportRowsPerSec | >= 20000 | 30000 | ok |');
  });

  it('returns null for a size without budgets (10m before Task 23)', () => {
    expect(checkBudgets(good, budgets, '10m')).toBeNull();
  });
});

describe('signal handling', () => {
  it('signalCleanup attempts every step even when one fails', async () => {
    const done: string[] = [];
    const err = console.error;
    console.error = () => {};
    try {
      await signalCleanup({
        stopSamplers: () => {
          done.push('samplers');
          throw new Error('x');
        },
        stopWorkers: async () => {
          done.push('workers');
          throw new Error('y');
        },
        dropDb: async () => {
          done.push('db');
        },
      });
    } finally {
      console.error = err;
    }
    expect(done).toEqual(['samplers', 'workers', 'db']);
  });

  it('SIGTERM to the harness: exit 143, no worker child left, bench database dropped', async () => {
    const url = process.env.RECONCILE_TEST_PG_URL!;
    const out = await mkdtemp(join(tmpdir(), 'bench-sig-'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/benchmark.ts', '--size', '100k', '--workers', '2', '--database-url', url, '--out-dir', out], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pids: number[] = [];
    const lines: string[] = [];
    const spawned = new Promise<void>((resolve) => {
      createInterface({ input: child.stdout! }).on('line', (l) => {
        lines.push(l);
        const m = /worker spawned pid (\d+)/.exec(l);
        if (m) pids.push(Number(m[1]));
        if (pids.length === 2) resolve();
      });
    });
    createInterface({ input: child.stderr! }).on('line', (l) => lines.push(l));
    const exited = once(child, 'exit');
    try {
      await Promise.race([spawned, exited.then(() => { throw new Error(`harness exited early: ${lines.join('\n')}`); })]);
      await new Promise((r) => setTimeout(r, 1500)); // workers started, imports running
      child.kill('SIGTERM');
      const [code] = await exited;
      expect(code).toBe(143);
      const aliveAfter = pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      expect(aliveAfter).toEqual([]);
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      const { rows } = await c.query(`SELECT datname FROM pg_database WHERE datname LIKE 'bench\\_%'`);
      await c.end();
      expect(rows).toEqual([]);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      await rm(out, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('committed budgets (packages/bench/budgets.json)', () => {
  const root = new URL('../../../', import.meta.url);
  const budgets: Budgets = JSON.parse(readFileSync(new URL('packages/bench/budgets.json', root), 'utf8'));
  const report = (f: string): BenchResult => JSON.parse(readFileSync(new URL(`docs/benchmarks/${f}`, root), 'utf8'));

  it('every budget cites its source (measured value, report, margin rule)', () => {
    expect(budgets.workerRssCapSource).toMatch(/\.json/);
    for (const [size, b] of Object.entries(budgets.sizes)) {
      const keys = Object.keys(b).filter((k) => k !== 'sources');
      expect(Object.keys(b.sources ?? {}).sort(), size).toEqual(keys.sort());
    }
  });

  it('pass on the committed official reports', () => {
    // 12.65 GiB profile (Task 23): the reports the budgets were derived from
    for (const [size, f] of [
      ['100k', '2026-11-25-100k-t23.json'],
      ['100k', 'sweep/2026-11-25-100k-t22b.json'],
      ['1m', '2026-11-25-1m-t23.json'],
      ['1m', 'sweep/2026-11-25-1m-t22b.json'],
      ['10m', '2026-11-25-10m-measure.json'],
    ] as const) {
      const rows = checkBudgets(budgetMetrics(report(f)), budgets, size)!;
      expect(rows.filter((r) => !r.ok), `${size}: ${formatBudgetTable(rows)}`).toEqual([]);
    }
  });
});
