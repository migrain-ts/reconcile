import { defaultRuleSet } from '@reconcile/core';
import { describe, expect, it } from 'vitest';
import { monthParity, planJobs } from './planner.js';

const plan = (months: string[], rules = defaultRuleSet) => planJobs('7', '3', rules, months);
const phasesOf = (jobs: ReturnType<typeof plan>, kind: string) =>
  jobs.filter((j) => j.kind === kind).map((j) => j.phase);

describe('planJobs', () => {
  it('phase 1 has one pass1 per bucket, phase 6 one finalize; all carry run and campaign', () => {
    const jobs = plan(['2025-01-01']);
    const p1 = jobs.filter((j) => j.kind === 'pass1');
    expect(p1).toHaveLength(64);
    expect(p1.every((j) => j.phase === 1)).toBe(true);
    expect(p1.map((j) => (j.params as { bucket: number }).bucket)).toEqual([...Array(64).keys()]);
    const fin = jobs.filter((j) => j.kind === 'finalize');
    expect(fin).toEqual([{ runId: '7', campaignId: '3', kind: 'finalize', phase: 6, params: {} }]);
    expect(jobs.every((j) => j.runId === '7' && j.campaignId === '3')).toBe(true);
  });

  it('adjacent months land in different phases for pass2 and pass3', () => {
    const jobs = plan(['2025-01-01', '2025-02-01']);
    const p2 = phasesOf(jobs, 'pass2');
    const p3 = phasesOf(jobs, 'pass3');
    expect(p2.sort()).toEqual([2, 3]);
    expect(p3.sort()).toEqual([4, 5]);
  });

  it('parity formula: Jan 2025 odd, Mar 2025 same as Jan; Dec to Jan differs', () => {
    expect(monthParity('2025-01-01')).toBe(1);
    expect(monthParity('2025-03-01')).toBe(monthParity('2025-01-01'));
    expect(monthParity('2024-12-01')).not.toBe(monthParity('2025-01-01'));
    for (let y = 2023; y < 2027; y++)
      for (let m = 1; m <= 12; m++) {
        const a = `${y}-${String(m).padStart(2, '0')}-01`;
        const ny = m === 12 ? y + 1 : y;
        const nm = m === 12 ? 1 : m + 1;
        const b = `${ny}-${String(nm).padStart(2, '0')}-01`;
        expect(monthParity(a)).not.toBe(monthParity(b));
      }
  });

  it('puts pass2 even months in phase 2, odd in 3; pass3 in 4 and 5', () => {
    const jobs = plan(['2025-01-01', '2025-03-01', '2025-02-01']);
    const at = (kind: string, phase: number) =>
      jobs.filter((j) => j.kind === kind && j.phase === phase).map((j) => (j.params as { month: string }).month);
    expect(at('pass2', 2)).toEqual(['2025-02-01']);
    expect(at('pass2', 3)).toEqual(['2025-01-01', '2025-03-01']);
    expect(at('pass3', 4)).toEqual(['2025-02-01']);
    expect(at('pass3', 5)).toEqual(['2025-01-01', '2025-03-01']);
  });

  it('no months: only pass1 and finalize; exact disabled: no pass1', () => {
    expect(new Set(plan([]).map((j) => j.kind))).toEqual(new Set(['pass1', 'finalize']));
    const off = { ...defaultRuleSet, passes: { ...defaultRuleSet.passes, exact: { enabled: false } } };
    expect(plan([], off).map((j) => j.kind)).toEqual(['finalize']);
  });
});
