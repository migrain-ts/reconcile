/**
 * Benchmark budgets (Task 19, `pnpm bench --assert-budgets`): numeric limits fixed from the measured
 * baseline (packages/bench/budgets.json, docs/ARCHITECTURE.md "bench / budgets"). Pure: the harness
 * feeds the measured metrics, the checker returns one row per budget.
 */

/** Metrics of one benchmark run that budgets apply to. */
export interface BudgetMetrics {
  totalWallSeconds: number;
  importRowsPerSec: number;
  workerPeakRssMb: number;
  autoPrecision: number;
  recall: number;
  autoRecall: number;
  ambiguousAutoMatched: number;
}

/** Limits of one size class; every field optional (absent = not budgeted). */
import type { BenchResult } from './report.js';

/** Budget metrics of a complete report (the JSON written by the harness); throws on a partial one. */
export function budgetMetrics(r: BenchResult): BudgetMetrics {
  if (!r.run || !r.import || !r.memory || !r.accuracy) throw new Error('incomplete benchmark result');
  return {
    totalWallSeconds: r.run.totalWallMs / 1000,
    importRowsPerSec: r.import.overallRowsPerSec,
    workerPeakRssMb: Math.max(0, ...r.memory.processes.filter((p) => p.role.startsWith('worker')).map((p) => p.peakRssMb)),
    autoPrecision: r.accuracy.autoPrecision,
    recall: r.accuracy.recall,
    autoRecall: r.accuracy.autoRecall,
    ambiguousAutoMatched: r.accuracy.ambiguousAutoMatched,
  };
}

export interface SizeBudget {
  maxTotalWallSeconds?: number;
  minImportRowsPerSec?: number;
  maxWorkerPeakRssMb?: number;
  minAutoPrecision?: number;
  minRecall?: number;
  minAutoRecall?: number;
  maxAmbiguousAutoMatched?: number;
  /** Per budget: the measured value, the committed report(s) and the margin rule it comes from. */
  sources?: Record<string, string>;
}

export interface Budgets {
  version: number;
  hardwareProfile: Record<string, unknown>;
  /** Hard per-worker-process RSS cap, independent of the size (spec §5.7). */
  workerRssCapMb: number;
  workerRssCapSource?: string;
  /** Size class key: `100k`, `1m`, ... (`-per-side` suffixed for per-side runs). */
  sizes: Record<string, SizeBudget>;
}

export interface BudgetRow {
  name: string;
  op: '<=' | '>=';
  limit: number;
  measured: number;
  ok: boolean;
}

const RULES: { key: Exclude<keyof SizeBudget, 'sources'>; metric: keyof BudgetMetrics; op: '<=' | '>=' }[] = [
  { key: 'maxTotalWallSeconds', metric: 'totalWallSeconds', op: '<=' },
  { key: 'minImportRowsPerSec', metric: 'importRowsPerSec', op: '>=' },
  { key: 'maxWorkerPeakRssMb', metric: 'workerPeakRssMb', op: '<=' },
  { key: 'minAutoPrecision', metric: 'autoPrecision', op: '>=' },
  { key: 'minRecall', metric: 'recall', op: '>=' },
  { key: 'minAutoRecall', metric: 'autoRecall', op: '>=' },
  { key: 'maxAmbiguousAutoMatched', metric: 'ambiguousAutoMatched', op: '<=' },
];

/**
 * One row per budget of `sizeKey` plus the size-independent worker RSS cap. Returns null when the
 * budgets have no entry for that size (nothing to assert: e.g. 10m before Task 23).
 */
export function checkBudgets(m: BudgetMetrics, b: Budgets, sizeKey: string): BudgetRow[] | null {
  const size = b.sizes[sizeKey];
  if (!size) return null;
  const rows: BudgetRow[] = [];
  const add = (name: string, op: '<=' | '>=', limit: number, measured: number): void => {
    rows.push({ name, op, limit, measured, ok: op === '<=' ? measured <= limit : measured >= limit });
  };
  add('workerRssCapMb (all sizes)', '<=', b.workerRssCapMb, m.workerPeakRssMb);
  for (const r of RULES) {
    const limit = size[r.key];
    if (limit !== undefined) add(r.key, r.op, limit, m[r.metric]);
  }
  return rows;
}

/** Markdown table of the rows; violations marked FAIL. */
export function formatBudgetTable(rows: BudgetRow[]): string {
  const fmt = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(4));
  return [
    '| budget | limit | measured | result |',
    '|---|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${r.op} ${fmt(r.limit)} | ${fmt(r.measured)} | ${r.ok ? 'ok' : 'FAIL'} |`),
  ].join('\n');
}
