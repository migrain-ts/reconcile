import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { defaultRuleSet } from './rules.js';
import { scoreCandidate, similarity } from './score.js';
import type { NormalizedTx } from './types.js';

const cfg = defaultRuleSet.passes.fuzzy;
const tx = (o: Partial<NormalizedTx> = {}): NormalizedTx => ({
  side: 'ledger',
  externalId: null,
  amountMinor: 1000n,
  currency: 'EUR',
  bookedOn: '2025-03-10',
  referenceNorm: '',
  counterpartyNorm: '',
  labelNorm: '',
  dedupKey: '',
  bucket: 0,
  ...o,
});

describe('similarity', () => {
  it('empty is 0, even vs empty', () => {
    expect(similarity('', '')).toBe(0);
    expect(similarity('abc', '')).toBe(0);
  });
  it('identical is 1, disjoint is 0', () => {
    expect(similarity('abc shop', 'abc shop')).toBe(1);
    expect(similarity('abc', 'xyz')).toBe(0);
  });
  it('whitespace-only strings behave like empty', () => {
    expect(similarity(' ', ' ')).toBe(0);
    expect(similarity('abc', '  ')).toBe(0);
  });
  it('short strings (< 3 chars) are a single gram', () => {
    expect(similarity('ab', 'ab')).toBe(1);
    expect(similarity('ab', 'abc')).toBe(0);
  });
  it('is symmetric and in [0,1]', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const s = similarity(a, b);
        return s === similarity(b, a) && s >= 0 && s <= 1;
      }),
    );
  });
});

describe('scoreCandidate', () => {
  it('empty text fields score 0 even when both empty', () => {
    const r = scoreCandidate(tx(), tx({ side: 'bank' }), cfg);
    expect(r.components.reference).toBe(0);
    expect(r.components.counterparty).toBe(0);
    expect(r.components.label).toBe(0);
    expect(r.components.amount).toBe(1);
    expect(r.components.date).toBe(1);
  });
  it('identical full tx score 1', () => {
    const f = { referenceNorm: 'INV42', counterpartyNorm: 'acme corp', labelNorm: 'payment invoice 42' };
    expect(scoreCandidate(tx(f), tx({ ...f, side: 'bank' }), cfg).score).toBe(1);
  });
  it('different currencies score 0', () => {
    const r = scoreCandidate(tx(), tx({ currency: 'USD' }), cfg);
    expect(r.score).toBe(0);
    expect(Object.values(r.components).every((c) => c === 0)).toBe(true);
  });
  it('date component uses day difference', () => {
    const r = scoreCandidate(tx(), tx({ bookedOn: '2025-03-13' }), cfg);
    expect(r.components.date).toBeCloseTo(1 - 3 / 7, 12);
    expect(scoreCandidate(tx(), tx({ bookedOn: '2025-04-13' }), cfg).components.date).toBe(0);
  });
  it('dateWindowDays 0: same day -> 1, other day -> 0, score finite', () => {
    const c0 = { ...cfg, dateWindowDays: 0 };
    const same = scoreCandidate(tx(), tx(), c0);
    expect(same.components.date).toBe(1);
    expect(Number.isFinite(same.score)).toBe(true);
    const diff = scoreCandidate(tx(), tx({ bookedOn: '2025-03-11' }), c0);
    expect(diff.components.date).toBe(0);
    expect(Number.isFinite(diff.score)).toBe(true);
  });
  it('is symmetric on numeric components', () => {
    const a = tx({ amountMinor: 1000n, bookedOn: '2025-03-10' });
    const b = tx({ amountMinor: 1200n, bookedOn: '2025-03-12' });
    expect(scoreCandidate(a, b, cfg).components.amount).toBe(scoreCandidate(b, a, cfg).components.amount);
    expect(scoreCandidate(a, b, cfg).components.date).toBe(scoreCandidate(b, a, cfg).components.date);
  });
  it('score is non-increasing with amount gap', () => {
    fc.assert(
      fc.property(fc.nat(2000), fc.nat(2000), (d1, d2) => {
        const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
        const s = (d: number) => scoreCandidate(tx(), tx({ amountMinor: 1000n + BigInt(d) }), cfg).score;
        return s(lo) >= s(hi);
      }),
    );
  });
});
