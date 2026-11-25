import type { Accuracy } from './accuracy.js';
import { formatAccuracy } from './accuracy.js';
import type { BudgetRow } from './budgets.js';
import { formatBudgetTable } from './budgets.js';
import type { Hardware } from './hardware.js';

/**
 * Benchmark report model and its markdown rendering (pure; the harness is benchmark.ts). The JSON
 * written next to the markdown is this object as is.
 */

/** One finished job, from the worker's `<kind> done` log line (`time` = end, epoch ms; `ms` = handler). */
export interface JobTiming {
  kind: string;
  jobId: string;
  end: number;
  ms: number;
}

export interface PassSummary {
  kind: string;
  jobs: number;
  /** first job start .. last job end, ms (start = end - handler ms). */
  windowMs: number;
  sumJobMs: number;
  medianJobMs: number;
  maxJobMs: number;
  /** transactions in active match_items of this pass (pass1-3) or orphan anomalies (finalize). */
  rowsResolved: number | null;
  matches: number | null;
  /** WAL written during the window (pg_current_wal_lsn deltas sampled by the harness). */
  walBytes: number | null;
}

export interface ProcessMemory {
  role: string;
  pid: number;
  peakRssMb: number;
  /** peak RSS while jobs of that kind were running (kinds observed by the harness job sampler). */
  peakByKind: Record<string, number>;
}

export interface Relation {
  name: string;
  kind: 'table' | 'index';
  table: string;
  bytes: number;
}

export interface Explain {
  name: string;
  note: string;
  executionMs: number | null;
  plan: string;
}

export interface BenchResult {
  meta: {
    date: string;
    gitSha: string;
    gitDirty: boolean;
    command: string;
    node: string;
    pnpm: string;
    size: string;
    perSide: boolean;
    seed: number;
    totalRows: number;
    workers: number;
    concurrency: number;
    workerEnv: Record<string, string>;
    database: string;
    postgresMode: string;
    complete: boolean;
    /** host 1-min load average (os.loadavg) before the run and after the run ended: other load on the machine. */
    loadAvg: { start: number; end: number | null };
  };
  hardware: Hardware | null;
  dataset: { dir: string; reused: boolean; genSeconds: number | null; ledgerRows: number; bankRows: number; counts: Record<string, number> } | null;
  import: { wallMs: number; perSide: { side: string; rows: number; ms: number; rowsPerSec: number }[]; overallRowsPerSec: number } | null;
  run: { status: string; startRunMs: number | null; runWallMs: number; totalWallMs: number; jobFailed: number; leaseLost: number } | null;
  passes: PassSummary[];
  /** every finished pass job (JSON only): kind, jobId, start/end epoch ms, handler ms. */
  jobs: (JobTiming & { start: number })[];
  finalizeSteps: Record<string, number> | null;
  memory: { processes: ProcessMemory[]; postgresPeakMb: number | null; postgresSource: string; samples: number } | null;
  db: { databaseBytes: number; transactions: number; relations: Relation[] } | null;
  counts: { matchesByPassStatus: Record<string, number>; anomaliesByType: Record<string, number> } | null;
  checks: Record<string, string | number | null>;
  explain: Explain[];
  accuracy: Accuracy | null;
  budgets: { sizeKey: string; rows: BudgetRow[] | null } | null;
}

export function fmtBytes(n: number | null): string {
  if (n === null) return 'not measured';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (Math.abs(v) >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`;
}

export function fmtMs(ms: number | null): string {
  if (ms === null) return 'not measured';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 120_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export function fmtInt(n: number | null): string {
  return n === null ? 'not measured' : Math.round(n).toLocaleString('en-US').replace(/,/g, ' ');
}

export function mdTable(headers: string[], rows: (string | number)[][]): string {
  return [`| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * Per-kind summary of finished jobs. `walAt(t)` returns the cumulative WAL position (bytes) sampled
 * closest to epoch ms t (null when not sampled). Replayed jobs count once per execution.
 */
export function summarizePasses(
  timings: JobTiming[],
  resolved: Record<string, { rows: number; matches: number | null }>,
  walAt: (t: number) => number | null,
): PassSummary[] {
  const out: PassSummary[] = [];
  for (const kind of ['pass1', 'pass2', 'pass3', 'finalize']) {
    const js = timings.filter((j) => j.kind === kind);
    if (!js.length) continue;
    const start = Math.min(...js.map((j) => j.end - j.ms));
    const end = Math.max(...js.map((j) => j.end));
    const w0 = walAt(start);
    const w1 = walAt(end);
    out.push({
      kind,
      jobs: js.length,
      windowMs: end - start,
      sumJobMs: js.reduce((a, j) => a + j.ms, 0),
      medianJobMs: median(js.map((j) => j.ms)),
      maxJobMs: Math.max(...js.map((j) => j.ms)),
      rowsResolved: resolved[kind]?.rows ?? null,
      matches: resolved[kind]?.matches ?? null,
      walBytes: w0 !== null && w1 !== null ? w1 - w0 : null,
    });
  }
  return out;
}

/** First lines of a plan, plus every line holding a key node or timing (index use, triggers). */
export function trimPlan(plan: string, maxLines = 40): string {
  const lines = plan.split('\n');
  if (lines.length <= maxLines) return plan;
  const key = /Scan|Join|Sort|Aggregate|Trigger|Execution Time|Planning Time|SubPlan|Heap Fetches|Index Cond|Rows Removed|Buffers: shared/;
  const kept = lines.filter((l, i) => i < 12 || key.test(l));
  return (kept.length > maxLines ? kept.slice(0, maxLines) : kept).join('\n') + `\n... (${lines.length} plan lines, trimmed)`;
}

/** Linear 10M extrapolation from a measured run (labelled as such in the report). */
export function extrapolate(r: BenchResult, targetRows: number): { dbBytes: number; transactionsBytes: number; wallMs: number | null } | null {
  if (!r.db || r.db.transactions === 0) return null;
  const f = targetRows / r.db.transactions;
  const tx = r.db.relations.filter((x) => x.table === 'transactions').reduce((a, x) => a + x.bytes, 0);
  return { dbBytes: r.db.databaseBytes * f, transactionsBytes: tx * f, wallMs: r.run ? r.run.totalWallMs * f : null };
}

export function renderMarkdown(r: BenchResult): string {
  const m = r.meta;
  const s: string[] = [];
  s.push(`# Benchmark ${m.size}${m.perSide ? ' per side' : ''} — ${m.date}`);
  if (!m.complete) s.push('', '> PARTIAL REPORT: the harness was still running or stopped early; missing sections are not measured.');
  s.push(
    '',
    '## Reproduce',
    '',
    mdTable(['field', 'value'], [
      ['command', `\`${m.command}\``],
      ['git SHA', `${m.gitSha}${m.gitDirty ? ' (working tree dirty)' : ''}`],
      ['dataset', `seed ${m.seed}, ${fmtInt(m.totalRows)} rows requested (${m.perSide ? 'per side' : 'total, both sides'})`],
      ['workers', `${m.workers} process(es) x concurrency ${m.concurrency}`],
      ['worker env', Object.entries(m.workerEnv).map(([k, v]) => `${k}=${v}`).join(' ')],
      ['database', `${m.database} (${m.postgresMode})`],
      ['node / pnpm', `${m.node} / ${m.pnpm}`],
      ['host load average (1 min)', `${m.loadAvg.start.toFixed(1)} before, ${m.loadAvg.end === null ? 'n/a' : m.loadAvg.end.toFixed(1)} after the run (other processes and containers share the machine)`],
    ]),
  );
  if (r.hardware) {
    const h = r.hardware;
    s.push(
      '',
      '## Hardware',
      '',
      mdTable(['field', 'value'], [
        ['CPU', `${h.cpu}, ${h.cores} cores`],
        ['RAM', `${h.ramGb} GB`],
        ['disk', h.disk],
        ['Postgres', h.postgresVersion],
        ['Docker limits', h.dockerLimits ?? 'not in Docker'],
      ]),
      '',
      'Postgres settings (non-default ones and the key sizing ones; `[source]` when not default):',
      '',
      mdTable(['setting', 'value'], Object.entries(h.pgSettings).map(([k, v]) => [k, v])),
    );
  }
  if (r.dataset) {
    const d = r.dataset;
    s.push(
      '',
      '## Dataset',
      '',
      `${fmtInt(d.ledgerRows)} ledger + ${fmtInt(d.bankRows)} bank rows (${d.reused ? 'reused from' : 'generated into'} \`${d.dir}\`${d.genSeconds !== null ? `, ${d.genSeconds.toFixed(1)} s` : ''}). Rows per category: ${Object.entries(d.counts).map(([k, v]) => `${k} ${fmtInt(v)}`).join(', ')}.`,
    );
  }
  if (r.run && r.import) {
    s.push(
      '',
      '## Headline',
      '',
      mdTable(['measure', 'value'], [
        ['total wall time (worker spawn -> run completed)', fmtMs(r.run.totalWallMs)],
        ['import wall time (pipeline start, incl. campaign + import registration with sha256 and worker start-up, -> last import done)', fmtMs(r.import.wallMs)],
        ['import throughput overall', `${fmtInt(r.import.overallRowsPerSec)} rows/s`],
        ['startRun (product ANALYZE + plan + enqueue)', fmtMs(r.run.startRunMs)],
        ['run wall time (startRun -> completed)', fmtMs(r.run.runWallMs)],
        ['run status', `${r.run.status} (job failed lines ${r.run.jobFailed}, lease lost ${r.run.leaseLost})`],
        ['peak worker RSS (max over worker processes)', r.memory ? `${Math.max(0, ...r.memory.processes.filter((p) => p.role.startsWith('worker')).map((p) => p.peakRssMb)).toFixed(0)} MB` : 'not measured'],
        ['database size', r.db ? fmtBytes(r.db.databaseBytes) : 'not measured'],
        ['autoPrecision / recall', r.accuracy ? `${r.accuracy.autoPrecision.toFixed(4)} / ${r.accuracy.recall.toFixed(4)}` : 'not measured'],
      ]),
      '',
      '### Import',
      '',
      mdTable(['side', 'rows', 'job wall time', 'rows/s'], r.import.perSide.map((x) => [x.side, fmtInt(x.rows), fmtMs(x.ms), fmtInt(x.rowsPerSec)])),
      '',
      'Per-side time = first harness poll seeing the import job running -> first poll seeing it done (250 ms resolution; includes worker start-up for the first jobs). Indexes of migrations 001-006 are present during the COPY (product path, R33).',
    );
  }
  if (r.passes.length) {
    s.push(
      '',
      '### Passes',
      '',
      mdTable(
        ['pass', 'jobs', 'wall window', 'sum of job durations', 'median job', 'max job', 'rows resolved', 'matches', 'WAL'],
        r.passes.map((p) => [p.kind, p.jobs, fmtMs(p.windowMs), fmtMs(p.sumJobMs), fmtMs(p.medianJobMs), fmtMs(p.maxJobMs), fmtInt(p.rowsResolved), fmtInt(p.matches), fmtBytes(p.walBytes)]),
      ),
      '',
      'Job durations are the handlers\' own `ms` (worker log lines `<kind> done`); window = first job start to last job end. Rows resolved = transactions in active `match_items` of the pass\'s matches (pass 1-3) or orphan anomalies inserted (finalize). WAL = `pg_current_wal_lsn` delta over the window (sampled every 250 ms; whole server).',
    );
    if (r.finalizeSteps) s.push('', `Finalize steps (ms, from its log line): ${Object.entries(r.finalizeSteps).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  }
  if (r.memory) {
    s.push(
      '',
      '## Memory (peak RSS, sampled every 500 ms with `ps -o rss=`)',
      '',
      mdTable(['process', 'pid', 'peak RSS', 'peak while a job of that kind ran in any process (upper bound: the tag is global, not per process)'], r.memory.processes.map((p) => [p.role, p.pid, `${p.peakRssMb.toFixed(0)} MB`, Object.entries(p.peakByKind).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ') || '-'])),
      '',
      `Postgres: peak ${r.memory.postgresPeakMb === null ? 'not measured' : `${r.memory.postgresPeakMb.toFixed(0)} MB`} (${r.memory.postgresSource}). ${r.memory.samples} samples.`,
    );
  }
  if (r.db) {
    const tx = r.db.transactions;
    const txRel = r.db.relations.filter((x) => x.table === 'transactions');
    const heap = txRel.filter((x) => x.kind === 'table').reduce((a, x) => a + x.bytes, 0);
    const idx = txRel.filter((x) => x.kind === 'index').reduce((a, x) => a + x.bytes, 0);
    s.push(
      '',
      '## Database size',
      '',
      `Database ${fmtBytes(r.db.databaseBytes)} for ${fmtInt(tx)} transactions: ${(r.db.databaseBytes / Math.max(1, tx)).toFixed(0)} B per transaction overall; \`transactions\` heap ${(heap / Math.max(1, tx)).toFixed(0)} B/row + its indexes ${(idx / Math.max(1, tx)).toFixed(0)} B/row.`,
      '',
      mdTable(['relation', 'kind', 'table', 'size'], r.db.relations.filter((x) => x.bytes > 64 * 1024).map((x) => [x.name, x.kind, x.table, fmtBytes(x.bytes)])),
    );
    // measured at 10M or above: an "extrapolation" to 10M would only repeat (or shrink) the measure
    const e = tx < 10_000_000 ? extrapolate(r, 10_000_000) : null;
    if (e) {
      s.push(
        '',
        `**Extrapolation (linear, not measured) to 10M transactions:** database ~${fmtBytes(e.dbBytes)}, \`transactions\` + its indexes ~${fmtBytes(e.transactionsBytes)}, total wall time ~${fmtMs(e.wallMs)} if everything stayed linear (it will not once the hot indexes stop fitting in RAM).`,
      );
    }
  }
  if (r.counts) {
    s.push(
      '',
      '## Results',
      '',
      `Matches by pass/status: ${Object.entries(r.counts.matchesByPassStatus).map(([k, v]) => `${k} ${fmtInt(v)}`).join(', ')}. Anomalies by type: ${Object.entries(r.counts.anomaliesByType).map(([k, v]) => `${k} ${fmtInt(v)}`).join(', ')}.`,
    );
  }
  if (r.accuracy) s.push('', '## Accuracy (evaluateAccuracy vs truth.csv)', '', formatAccuracy(r.accuracy));
  if (Object.keys(r.checks).length) {
    s.push('', '## Deferred checks (ARCHITECTURE notes tagged Task 19)', '', mdTable(['check', 'value'], Object.entries(r.checks).map(([k, v]) => [k, v === null ? 'not measured' : String(v)])));
  }
  if (r.explain.length) {
    s.push('', '## Hot query plans (EXPLAIN (ANALYZE, BUFFERS), after the run, real parameters)');
    for (const x of r.explain) {
      s.push('', `### ${x.name} — ${x.executionMs === null ? 'n/a' : `${x.executionMs.toFixed(1)} ms`}`, '', x.note, '', '```', trimPlan(x.plan), '```');
    }
  }
  if (r.budgets) {
    s.push('', `## Budgets (\`${r.budgets.sizeKey}\`)`, '', r.budgets.rows ? formatBudgetTable(r.budgets.rows) : 'No budget defined for this size class (packages/bench/budgets.json).');
  }
  return s.join('\n') + '\n';
}
