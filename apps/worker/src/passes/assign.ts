import type { NormalizedTx, RuleSet } from '@reconcile/core';

/** A scored (ledger, bank) candidate pair; ids are bigint ids as decimal strings. */
export interface ScoredPair {
  ledgerId: string;
  bankId: string;
  score: number;
}

/** Numeric order of non-negative decimal id strings (no leading zeros), without BigInt. */
export function cmpId(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

const byScore = (x: ScoredPair, y: ScoredPair): number =>
  y.score - x.score || cmpId(x.ledgerId, y.ledgerId) || cmpId(x.bankId, y.bankId);

/** Float slack so that a gap of exactly ambiguityDelta (0.95 - 0.90) is not ambiguous. */
const EPS = 1e-9;

/**
 * Deterministic greedy assignment of one block (pure; the Hungarian algorithm was not retained).
 * Pairs are taken by descending score, ties by lowest ledger id then lowest bank id (so the input
 * order never matters). The best remaining pair (l, b) is accepted unless a rival is within
 * `ambiguityDelta` of it: another remaining pair of l (two banks for one ledger) or of b (two
 * ledgers for one bank, the symmetric bank-side check). Then nothing is accepted: the pair and its
 * rivals form one ambiguous group and every ledger and bank of the group is blocked (none of them
 * is matched elsewhere in the block). A pair whose ledger or bank is already taken or blocked is
 * skipped, so a taken bank no longer counts as a rival and is never assigned twice.
 * A perfect tie of two candidates of one row is a gap of 0, hence ambiguous; the id order only
 * decides between pairs that do not compete (or when ambiguityDelta is 0).
 */
export function assignBlock(
  candidates: ScoredPair[],
  cfg: Pick<RuleSet['passes']['fuzzy'], 'ambiguityDelta'>,
): { chosen: ScoredPair[]; ambiguous: ScoredPair[][] } {
  const sorted = [...candidates].sort(byScore);
  const byLedger = new Map<string, ScoredPair[]>();
  const byBank = new Map<string, ScoredPair[]>();
  for (const p of sorted) {
    (byLedger.get(p.ledgerId) ?? byLedger.set(p.ledgerId, []).get(p.ledgerId)!).push(p);
    (byBank.get(p.bankId) ?? byBank.set(p.bankId, []).get(p.bankId)!).push(p);
  }
  const doneL = new Set<string>();
  const doneB = new Set<string>();
  const open = (q: ScoredPair) => !doneL.has(q.ledgerId) && !doneB.has(q.bankId);
  const chosen: ScoredPair[] = [];
  const ambiguous: ScoredPair[][] = [];
  for (const p of sorted) {
    if (!open(p)) continue;
    const rivals = new Set<ScoredPair>();
    for (const list of [byLedger.get(p.ledgerId)!, byBank.get(p.bankId)!]) {
      for (const q of list) {
        if (p.score - q.score >= cfg.ambiguityDelta - EPS) break; // lists are sorted by score
        if (q !== p && open(q)) rivals.add(q);
      }
    }
    if (rivals.size === 0) {
      chosen.push(p);
      doneL.add(p.ledgerId);
      doneB.add(p.bankId);
      continue;
    }
    const group = [p, ...[...rivals].sort(byScore)];
    for (const q of group) {
      doneL.add(q.ledgerId);
      doneB.add(q.bankId);
    }
    ambiguous.push(group);
  }
  return { chosen, ambiguous };
}

/** Members of a group must share this non-empty key with the target (an empty never equals an empty). */
export function sharesKey(a: NormalizedTx, b: NormalizedTx): boolean {
  return (
    (a.referenceNorm !== '' && a.referenceNorm === b.referenceNorm) ||
    (a.counterpartyNorm !== '' && a.counterpartyNorm === b.counterpartyNorm)
  );
}

/** Maximum eligible pool of a group search: at most sum(C(20, k), k = 1..5) = 21,699 DFS nodes per target. */
export const GROUP_POOL_MAX = 20;

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
type WithId = NormalizedTx & { id: string };

/**
 * Exact-sum group search (1:N / N:1). Eligible pool members: same currency as the target, a shared
 * non-empty reference or counterparty (`sharesKey`), non-zero amount of the target's sign and smaller
 * in absolute value (mixed-sign groups are not searched). The caller restricts the pool to the date
 * window. More than GROUP_POOL_MAX eligible members -> `overflow`, no search (cost bound).
 * Depth-first over the pool sorted by |amount| (then id), 2..maxGroupSize members, bigint sums,
 * pruned as soon as the running sum exceeds |target|; stops at the second solution.
 * Solutions list their members by id.
 */
export function searchGroups<T extends WithId>(
  target: NormalizedTx,
  pool: T[],
  maxGroupSize: number,
): { solutions: T[][]; overflow: boolean } {
  const goal = abs(target.amountMinor);
  const neg = target.amountMinor < 0n;
  const items = pool
    .filter(
      (t) =>
        t.currency === target.currency &&
        t.amountMinor !== 0n &&
        t.amountMinor < 0n === neg &&
        abs(t.amountMinor) < goal &&
        sharesKey(target, t),
    )
    .sort((a, b) => {
      const d = abs(a.amountMinor) - abs(b.amountMinor);
      return d < 0n ? -1 : d > 0n ? 1 : cmpId(a.id, b.id);
    });
  if (items.length > GROUP_POOL_MAX) return { solutions: [], overflow: true };
  const solutions: T[][] = [];
  const stack: T[] = [];
  const dfs = (start: number, sum: bigint): void => {
    for (let i = start; i < items.length && solutions.length < 2; i++) {
      const s = sum + abs(items[i]!.amountMinor);
      if (s > goal) break; // sorted ascending: every later item is at least as large
      stack.push(items[i]!);
      if (s === goal) {
        if (stack.length >= 2) solutions.push([...stack].sort((a, b) => cmpId(a.id, b.id)));
      } else if (stack.length < maxGroupSize) {
        dfs(i + 1, s);
      }
      stack.pop();
    }
  };
  if (goal > 0n) dfs(0, 0n);
  return { solutions, overflow: false };
}

/**
 * The unique group of 2..maxGroupSize pool lines whose amounts sum exactly to the target's, or null
 * when there is none, more than one (ambiguous) or the pool overflows (see searchGroups).
 */
export function findGroupMatch<T extends WithId>(target: NormalizedTx, pool: T[], maxGroupSize: number): T[] | null {
  const { solutions } = searchGroups(target, pool, maxGroupSize);
  return solutions.length === 1 ? solutions[0]! : null;
}
