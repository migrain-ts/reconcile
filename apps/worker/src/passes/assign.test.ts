import { describe, expect, it } from 'vitest';
import { defaultRuleSet, type NormalizedTx } from '@reconcile/core';
import { assignBlock, findGroupMatch, searchGroups, type ScoredPair } from './assign.js';

const cfg = defaultRuleSet.passes.fuzzy;
const p = (ledgerId: string, bankId: string, score: number): ScoredPair => ({ ledgerId, bankId, score });

type Tx = NormalizedTx & { id: string };
const tx = (id: string, amount: number, over: Partial<Tx> = {}): Tx => ({
  id,
  side: 'ledger',
  externalId: null,
  amountMinor: BigInt(amount),
  currency: 'EUR',
  bookedOn: '2025-02-10',
  referenceNorm: '',
  counterpartyNorm: 'acme',
  labelNorm: '',
  dedupKey: '',
  bucket: 0,
  ...over,
});

describe('assignBlock', () => {
  it('two candidates of one ledger at 0.96 and 0.94 (gap 0.02 < 0.05) -> ambiguous, nothing chosen', () => {
    const out = assignBlock([p('1', '10', 0.96), p('1', '11', 0.94)], cfg);
    expect(out.chosen).toEqual([]);
    expect(out.ambiguous).toEqual([[p('1', '10', 0.96), p('1', '11', 0.94)]]);
  });

  it('0.96 vs 0.80 -> the 0.96 pair is chosen', () => {
    const out = assignBlock([p('1', '11', 0.8), p('1', '10', 0.96)], cfg);
    expect(out).toEqual({ chosen: [p('1', '10', 0.96)], ambiguous: [] });
  });

  it('bank side is symmetric: one bank best for two ledgers within the delta -> ambiguous', () => {
    const out = assignBlock([p('1', '10', 0.9), p('2', '10', 0.88)], cfg);
    expect(out.chosen).toEqual([]);
    expect(out.ambiguous).toEqual([[p('1', '10', 0.9), p('2', '10', 0.88)]]);
  });

  it('perfect tie between two ledgers for one bank (ambiguityDelta 0) -> lowest ledger id wins, numerically', () => {
    const out = assignBlock([p('10', '5', 0.9), p('9', '5', 0.9)], { ...cfg, ambiguityDelta: 0 });
    expect(out).toEqual({ chosen: [p('9', '5', 0.9)], ambiguous: [] });
  });

  it('perfect tie between two banks of the same ledger (default delta) -> ambiguous', () => {
    const out = assignBlock([p('1', '11', 0.9), p('1', '10', 0.9)], cfg);
    expect(out.chosen).toEqual([]);
    expect(out.ambiguous).toEqual([[p('1', '10', 0.9), p('1', '11', 0.9)]]);
  });

  it('greedy by descending score never assigns a bank twice; a taken bank is no longer a rival', () => {
    // L1 takes B10 (0.99 vs L2's 0.90: gap 0.09). L2 then has only B11 left (0.84).
    const pairs = [p('1', '10', 0.99), p('2', '10', 0.9), p('2', '11', 0.84), p('1', '11', 0.5)];
    const out = assignBlock(pairs, cfg);
    expect(out).toEqual({ chosen: [p('1', '10', 0.99), p('2', '11', 0.84)], ambiguous: [] });
  });

  it('is deterministic whatever the input order', () => {
    const pairs = [p('1', '10', 0.97), p('2', '10', 0.95), p('3', '12', 0.8), p('2', '11', 0.85), p('4', '12', 0.79)];
    const ref = assignBlock(pairs, cfg);
    for (let i = 0; i < 10; i++) {
      const shuffled = [...pairs].sort(() => (((i * 7919) % 13) / 13 < 0.5 ? -1 : 1));
      expect(assignBlock(shuffled.reverse(), cfg)).toEqual(ref);
    }
  });
});

describe('findGroupMatch', () => {
  it('3 lines 10 + 20 + 30 for a target of 60 -> the 3 lines', () => {
    const pool = [tx('1', 10), tx('2', 20), tx('3', 30), tx('4', 70)];
    const got = findGroupMatch(tx('9', 60, { side: 'bank' }), pool, 5);
    expect(got?.map((t) => t.id)).toEqual(['1', '2', '3']);
  });

  it('two valid combinations -> null (ambiguous, both reported by searchGroups)', () => {
    const pool = [tx('1', 10), tx('2', 20), tx('3', 30), tx('4', 50)];
    const target = tx('9', 60, { side: 'bank' });
    expect(findGroupMatch(target, pool, 5)).toBeNull();
    expect(searchGroups(target, pool, 5).solutions.map((s) => s.map((t) => t.id))).toEqual([
      ['1', '2', '3'],
      ['1', '4'],
    ]);
  });

  it('needs a shared non-empty counterparty or reference and the same currency; amounts are exact bigints', () => {
    const big = 2n ** 60n;
    const target = tx('9', 0, { side: 'bank', amountMinor: big + 3n });
    const a = tx('1', 0, { amountMinor: big });
    const b = tx('2', 3);
    expect(findGroupMatch(target, [a, b], 5)?.map((t) => t.id)).toEqual(['1', '2']);
    expect(findGroupMatch(target, [a, { ...b, counterpartyNorm: 'other' }], 5)).toBeNull();
    expect(findGroupMatch(target, [a, { ...b, currency: 'USD' }], 5)).toBeNull();
    const noKey = { counterpartyNorm: '' };
    expect(findGroupMatch({ ...target, ...noKey }, [{ ...a, ...noKey }, { ...b, ...noKey }], 5)).toBeNull();
    const byRef = { counterpartyNorm: '', referenceNorm: 'INV7' };
    expect(findGroupMatch({ ...target, ...byRef }, [{ ...a, ...byRef }, { ...b, ...byRef }], 5)?.length).toBe(2);
  });

  it('respects maxGroupSize and the pool cap; negative targets use negative members', () => {
    const pool = [tx('1', 10), tx('2', 20), tx('3', 30)];
    expect(findGroupMatch(tx('9', 60), pool, 2)).toBeNull();
    const neg = [tx('1', -10), tx('2', -20), tx('3', 5)];
    expect(findGroupMatch(tx('9', -30), neg, 5)?.map((t) => t.id)).toEqual(['1', '2']);
    const many = Array.from({ length: 25 }, (_, i) => tx(String(i + 1), 1000 + i));
    const r = searchGroups(tx('99', 2001), many, 5);
    expect(r).toEqual({ solutions: [], overflow: true });
  });
});
