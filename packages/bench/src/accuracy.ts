import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { Category } from './truth.js';

/** Truth categories a correct engine should match (the others must stay unmatched). */
export const MATCHABLE: readonly Category[] = ['exact', 'amountDiff', 'dateShift', 'fuzzyLabel', 'oneToMany'];

export interface CategoryAccuracy {
  /** correct matches of this category / active matches touching it (any status); 1 when none. */
  precision: number;
  /** units found by an active auto|proposed|validated match / units. */
  recall: number;
  autoPrecision: number;
  autoRecall: number;
  found: number;
  autoFound: number;
  total: number;
  /** active matches touching a unit of this category. */
  matches: number;
}

export interface Accuracy {
  /** correct auto matches / auto matches (1 when there is none: check autoCount). */
  autoPrecision: number;
  /** matchable units found by an active auto|proposed|validated match / matchable units. */
  recall: number;
  autoRecall: number;
  proposedPrecision: number;
  autoCount: number;
  proposedCount: number;
  validatedCount: number;
  matchableUnits: number;
  /** ambiguous truth units touched by an auto match (must be 0). */
  ambiguousAutoMatched: number;
  /** ambiguous truth units touched by any active match (proposed is allowed: a human decides). */
  ambiguousMatched: number;
  /** orphanLedger/orphanBank units touched by any active match (always wrong). */
  orphanMatched: number;
  /** duplicate copies used in place of their original in a correct match (equivalence class). */
  duplicateCopyMatched: number;
  perCategory: Record<string, CategoryAccuracy>;
  /** a few incorrect matches, for diagnosis: `status: ledger ids , bank ids [categories]`. */
  incorrectSamples: string[];
}

interface Unit {
  ledger: string[];
  bank: string[];
  cat: Category;
}

const unitKey = (ledger: string[], bank: string[]): string => `${[...ledger].sort().join('|')},${[...bank].sort().join('|')}`;
const ratio = (n: number, d: number): number => (d === 0 ? 1 : n / d);

/**
 * Scores the campaign's matches of status auto|proposed|validated (their active items; a match with
 * no active item is still counted, as incorrect) against the
 * generator truth. Ids are the generator ids (`transactions.external_id`). A match is CORRECT iff
 * its (ledger id set, bank id set) equals a truth unit of a MATCHABLE category; for a `duplicate`
 * unit the copy may stand in for the original of the `exact` unit written just before it.
 */
export async function evaluateAccuracy(pool: Pool, campaignId: string, truthPath: string): Promise<Accuracy> {
  const lines = (await readFile(truthPath, 'utf8')).split('\n').slice(1).filter((l) => l !== '');
  const units: Unit[] = lines.map((l) => {
    const [ledger = '', bank = '', cat] = l.split(',');
    return { ledger: ledger ? ledger.split('|') : [], bank: bank ? bank.split('|') : [], cat: cat as Category };
  });
  const unitOfId = new Map<string, number>();
  const unitByKey = new Map<string, number>();
  const copyKeys = new Set<string>();
  units.forEach((u, i) => {
    for (const id of [...u.ledger, ...u.bank]) unitOfId.set(id, i);
    if (MATCHABLE.includes(u.cat)) unitByKey.set(unitKey(u.ledger, u.bank), i);
    if (u.cat === 'duplicate') {
      // The generator writes a duplicate unit as `l,b,exact` then `d,,duplicate` (generate.ts).
      const prev = units[i - 1];
      if (!prev || prev.cat !== 'exact') throw new Error(`truth line ${i + 2}: duplicate without its exact pair`);
      const k = unitKey(u.ledger, prev.bank);
      unitByKey.set(k, i - 1);
      copyKeys.add(k);
    }
  });

  const { rows } = await pool.query(
    `SELECT m.id, m.status, t.side, t.external_id
     FROM matches m
     LEFT JOIN match_items mi ON mi.match_id = m.id AND mi.active
     LEFT JOIN transactions t ON t.id = mi.transaction_id
     WHERE m.campaign_id = $1 AND m.status IN ('auto', 'proposed', 'validated')`,
    [campaignId],
  );
  const matches = new Map<string, { status: string; ledger: string[]; bank: string[] }>();
  for (const r of rows) {
    let m = matches.get(r.id);
    if (!m) matches.set(r.id, (m = { status: r.status, ledger: [], bank: [] }));
    if (r.side) (r.side === 'ledger' ? m.ledger : m.bank).push(r.external_id); // none: no active item
  }

  const cats = new Map<string, { found: Set<number>; autoFound: Set<number>; touching: number; correct: number; autoTouching: number; autoCorrect: number }>();
  for (const c of MATCHABLE) cats.set(c, { found: new Set(), autoFound: new Set(), touching: 0, correct: 0, autoTouching: 0, autoCorrect: 0 });
  const count = { auto: 0, proposed: 0, validated: 0 } as Record<string, number>;
  const correctByStatus = { auto: 0, proposed: 0, validated: 0 } as Record<string, number>;
  const ambiguousAuto = new Set<number>();
  const ambiguousAny = new Set<number>();
  const orphans = new Set<number>();
  const incorrectSamples: string[] = [];
  let duplicateCopyMatched = 0;

  for (const m of matches.values()) {
    const auto = m.status === 'auto';
    count[m.status]!++;
    const key = unitKey(m.ledger, m.bank);
    const hit = unitByKey.get(key);
    const touched = new Set<number>();
    for (const id of [...m.ledger, ...m.bank]) {
      const u = unitOfId.get(id);
      if (u !== undefined) touched.add(u);
    }
    for (const u of touched) {
      const cat = units[u]!.cat;
      const s = cats.get(cat);
      if (s) {
        s.touching++;
        if (auto) s.autoTouching++;
      }
      if (cat === 'ambiguous') {
        ambiguousAny.add(u);
        if (auto) ambiguousAuto.add(u);
      }
      if (cat === 'orphanLedger' || cat === 'orphanBank') orphans.add(u);
    }
    if (hit !== undefined) {
      correctByStatus[m.status]!++;
      if (copyKeys.has(key)) duplicateCopyMatched++;
      const s = cats.get(units[hit]!.cat)!;
      s.correct++;
      s.found.add(hit);
      if (auto) {
        s.autoCorrect++;
        s.autoFound.add(hit);
      }
    } else if (incorrectSamples.length < 20) {
      const cs = [...touched].map((u) => units[u]!.cat);
      incorrectSamples.push(`${m.status}: ${m.ledger.join('|')} , ${m.bank.join('|')} [${cs.join(' ')}]`);
    }
  }

  const perCategory: Record<string, CategoryAccuracy> = {};
  let matchable = 0;
  let found = 0;
  let autoFound = 0;
  for (const [c, s] of cats) {
    const total = units.filter((u) => u.cat === c).length;
    matchable += total;
    found += s.found.size;
    autoFound += s.autoFound.size;
    perCategory[c] = {
      precision: ratio(s.correct, s.touching),
      recall: ratio(s.found.size, total),
      autoPrecision: ratio(s.autoCorrect, s.autoTouching),
      autoRecall: ratio(s.autoFound.size, total),
      found: s.found.size,
      autoFound: s.autoFound.size,
      total,
      matches: s.touching,
    };
  }
  return {
    autoPrecision: ratio(correctByStatus.auto!, count.auto!),
    recall: ratio(found, matchable),
    autoRecall: ratio(autoFound, matchable),
    proposedPrecision: ratio(correctByStatus.proposed!, count.proposed!),
    autoCount: count.auto!,
    proposedCount: count.proposed!,
    validatedCount: count.validated!,
    matchableUnits: matchable,
    ambiguousAutoMatched: ambiguousAuto.size,
    ambiguousMatched: ambiguousAny.size,
    orphanMatched: orphans.size,
    duplicateCopyMatched,
    perCategory,
    incorrectSamples,
  };
}

/** Human-readable table (test log, report). */
export function formatAccuracy(a: Accuracy): string {
  const p = (x: number): string => x.toFixed(4);
  const out = [
    `auto: ${a.autoCount} matches, precision ${p(a.autoPrecision)}, recall ${p(a.autoRecall)} | proposed: ${a.proposedCount}, precision ${p(a.proposedPrecision)} | recall (any status) ${p(a.recall)} over ${a.matchableUnits} matchable units`,
    `ambiguous units auto-matched ${a.ambiguousAutoMatched}, matched (any status) ${a.ambiguousMatched} | orphan units matched ${a.orphanMatched} | duplicate copy used for its original ${a.duplicateCopyMatched}`,
    '| category | precision | recall | auto precision | auto recall | found | auto found | total | matches |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const [c, s] of Object.entries(a.perCategory)) {
    out.push(`| ${c} | ${p(s.precision)} | ${p(s.recall)} | ${p(s.autoPrecision)} | ${p(s.autoRecall)} | ${s.found} | ${s.autoFound} | ${s.total} | ${s.matches} |`);
  }
  if (a.incorrectSamples.length) out.push(`incorrect samples: ${a.incorrectSamples.join('; ')}`);
  return out.join('\n');
}
