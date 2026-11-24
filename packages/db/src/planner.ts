import type { RuleSet } from '@reconcile/core';
import type { NewJob } from './jobs.js';

/** Parity of a calendar month ('YYYY-MM-01'); adjacent calendar months always differ. */
export function monthParity(month: string): number {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return (y * 12 + m) % 2;
}

/**
 * Pure job plan of a run. Phases: 1 pass1 per bucket, 2/3 pass2 even/odd months,
 * 4/5 pass3 even/odd months, 6 finalize. Phases with no jobs are absent.
 */
export function planJobs(
  runId: string,
  campaignId: string,
  rules: RuleSet,
  months: string[],
): NewJob[] {
  const job = (kind: NewJob['kind'], phase: number, params: unknown): NewJob => ({
    runId,
    campaignId,
    kind,
    phase,
    params,
  });
  const jobs: NewJob[] = [];
  if (rules.passes.exact.enabled) {
    for (let bucket = 0; bucket < rules.buckets; bucket++) jobs.push(job('pass1', 1, { bucket }));
  }
  for (const [kind, first] of [
    ['pass2', 2],
    ['pass3', 4],
  ] as const) {
    for (const parity of [0, 1]) {
      for (const month of months) {
        if (monthParity(month) === parity) jobs.push(job(kind, first + parity, { month }));
      }
    }
  }
  jobs.push(job('finalize', 6, {}));
  return jobs;
}
