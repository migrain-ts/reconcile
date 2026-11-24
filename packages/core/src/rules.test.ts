import { describe, expect, it } from 'vitest';
import { defaultRuleSet, parseRuleSet } from './rules.js';

const f = defaultRuleSet.passes.fuzzy;
const withFuzzy = (x: object) => ({
  ...defaultRuleSet,
  passes: { ...defaultRuleSet.passes, fuzzy: { ...f, ...x } },
});

describe('rules', () => {
  it('default rule set has the specified values and parses', () => {
    expect(defaultRuleSet.version).toBe(1);
    expect(defaultRuleSet.buckets).toBe(64);
    expect(defaultRuleSet.passes.tolerance).toEqual({ amountAbsMinor: 100, amountPct: 0, dateWindowDays: 3 });
    expect(f.amountScaleMinor).toBe(500);
    expect(parseRuleSet(defaultRuleSet)).toEqual(defaultRuleSet);
  });
  it('rejects fuzzy dateWindowDays > 14', () => {
    expect(() => parseRuleSet(withFuzzy({ dateWindowDays: 15 }))).toThrow();
  });
  it('rejects tolerance dateWindowDays > 14', () => {
    expect(() =>
      parseRuleSet({
        ...defaultRuleSet,
        passes: { ...defaultRuleSet.passes, tolerance: { ...defaultRuleSet.passes.tolerance, dateWindowDays: 15 } },
      }),
    ).toThrow();
  });
  it('rejects weights not summing to 1', () => {
    expect(() => parseRuleSet(withFuzzy({ weights: { ...f.weights, amount: 0.4 } }))).toThrow();
  });
  it('rejects mis-ordered thresholds and bad amountScaleMinor', () => {
    expect(() => parseRuleSet(withFuzzy({ proposeScore: 0.99 }))).toThrow();
    expect(() => parseRuleSet(withFuzzy({ autoAcceptScore: 1.1 }))).toThrow();
    expect(() => parseRuleSet(withFuzzy({ amountScaleMinor: 0 }))).toThrow();
  });
  it('accepts weights summing to 1 within 1e-9', () => {
    expect(() => parseRuleSet(withFuzzy({ weights: { ...f.weights, amount: 0.35 + 1e-11 } }))).not.toThrow();
  });
});
