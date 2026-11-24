import type { RuleSet } from './rules.js';
import type { NormalizedTx } from './types.js';

type Components = { amount: number; date: number; reference: number; counterparty: number; label: number };

const DAY_MS = 86_400_000;

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const x of a) if (b.has(x)) common++;
  return (2 * common) / (a.size + b.size);
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length < 3) {
    out.add(s);
    return out;
  }
  for (let i = 0; i <= s.length - 3; i++) out.add(s.slice(i, i + 3));
  return out;
}

/** Mean of Dice on character trigrams and Dice on word tokens. In [0,1]; an empty string never matches (0). */
export function similarity(a: string, b: string): number {
  if (a.trim() === '' || b.trim() === '') return 0;
  const tokens = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
  return (dice(trigrams(a), trigrams(b)) + dice(tokens(a), tokens(b))) / 2;
}

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
}

export function scoreCandidate(
  l: NormalizedTx,
  b: NormalizedTx,
  cfg: RuleSet['passes']['fuzzy'],
): { score: number; components: Components } {
  if (l.currency !== b.currency) {
    return { score: 0, components: { amount: 0, date: 0, reference: 0, counterparty: 0, label: 0 } };
  }
  const delta = l.amountMinor - b.amountMinor;
  const absDelta = Number(delta < 0n ? -delta : delta);
  const components: Components = {
    amount: Math.max(0, 1 - absDelta / cfg.amountScaleMinor),
    date:
      cfg.dateWindowDays === 0
        ? dayDiff(l.bookedOn, b.bookedOn) === 0
          ? 1
          : 0
        : Math.max(0, 1 - dayDiff(l.bookedOn, b.bookedOn) / cfg.dateWindowDays),
    // empty never equals empty: reference is exact-match on non-empty values only
    reference: l.referenceNorm !== '' && l.referenceNorm === b.referenceNorm ? 1 : 0,
    counterparty: similarity(l.counterpartyNorm, b.counterpartyNorm),
    label: similarity(l.labelNorm, b.labelNorm),
  };
  const w = cfg.weights;
  const total = w.amount + w.date + w.reference + w.counterparty + w.label;
  const sum =
    w.amount * components.amount +
    w.date * components.date +
    w.reference * components.reference +
    w.counterparty * components.counterparty +
    w.label * components.label;
  return { score: Math.min(1, sum / total), components };
}
