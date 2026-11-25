import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Pool } from 'pg';
import { CATEGORIES, type Category } from './truth.js';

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

/** Category codes (index in CATEGORIES) of the truth units, and their flags (bits per unit). */
const CAT_CODE = new Map<Category, number>(CATEGORIES.map((c, i) => [c, i]));
const MATCHABLE_CODE = new Set(MATCHABLE.map((c) => CAT_CODE.get(c)!));
const EXACT = CAT_CODE.get('exact')!;
const DUPLICATE = CAT_CODE.get('duplicate')!;
const AMBIGUOUS = CAT_CODE.get('ambiguous')!;
const ORPHANS = new Set([CAT_CODE.get('orphanLedger')!, CAT_CODE.get('orphanBank')!]);
const F_FOUND = 1;
const F_AUTO_FOUND = 2;
const F_AMBIGUOUS_ANY = 4;
const F_AMBIGUOUS_AUTO = 8;
const F_ORPHAN = 16;

/** Typed array that doubles when written past its end (compact per-unit columns at 10M+ units). */
class Column<T extends Uint8Array | Uint16Array | Int32Array> {
  constructor(public a: T) {}
  set(i: number, v: number): void {
    if (i >= this.a.length) {
      let n = this.a.length * 2;
      while (n <= i) n *= 2;
      const b = new (this.a.constructor as new (n: number) => T)(n);
      b.set(this.a);
      this.a = b;
    }
    this.a[i] = v;
  }
  get(i: number): number {
    return i < this.a.length ? this.a[i]! : 0;
  }
}

/**
 * Generator id (`L000000123`, `B42`) -> value, without one string key per id: ids of the form
 * <letters><digits> live in one Int32Array per (letters, digit count), so `L1` and `L01` stay
 * distinct; any other id goes to a Map. Values are stored + 1 (0 = absent).
 */
class IdIndex {
  private readonly slots = new Map<string, Column<Int32Array>>();
  private readonly other = new Map<string, number>();
  private static split(id: string): [string, number] | null {
    const m = /^([A-Za-z]+)(\d{1,9})$/.exec(id);
    if (!m) return null;
    const n = Number(m[2]);
    return n <= 50_000_000 ? [`${m[1]}:${m[2]!.length}`, n] : null;
  }
  get(id: string): number | undefined {
    const k = IdIndex.split(id);
    if (!k) return this.other.get(id);
    const v = this.slots.get(k[0])?.get(k[1]) ?? 0;
    return v === 0 ? undefined : v - 1;
  }
  set(id: string, v: number): void {
    const k = IdIndex.split(id);
    if (!k) {
      this.other.set(id, v);
      return;
    }
    let c = this.slots.get(k[0]);
    if (!c) this.slots.set(k[0], (c = new Column(new Int32Array(1024))));
    c.set(k[1], v + 1);
  }
}

const ratio = (n: number, d: number): number => (d === 0 ? 1 : n / d);

/**
 * Scores the campaign's matches of status auto|proposed|validated (their active items; a match with
 * no active item is still counted, as incorrect) against the
 * generator truth. Ids are the generator ids (`transactions.external_id`). A match is CORRECT iff
 * its (ledger id set, bank id set) equals a truth unit of a MATCHABLE category; for a `duplicate`
 * unit the copy may stand in for the original of the `exact` unit written just before it.
 *
 * Memory (Task 23): the truth file is streamed line by line into typed columns (a few bytes per
 * unit, one Int32 slot per generator id) and the matches are read through a cursor, so a 10M-row
 * campaign fits in Node's default heap. Truth ids must be unique: an id on two lines is rejected.
 */
export async function evaluateAccuracy(pool: Pool, campaignId: string, truthPath: string): Promise<Accuracy> {
  // id -> unit * 2 + column (0 = ledger column of its truth line, 1 = bank column)
  const idx = new IdIndex();
  const cat = new Column(new Uint8Array(1 << 16));
  const nLedger = new Column(new Uint16Array(1 << 16));
  const nBank = new Column(new Uint16Array(1 << 16));
  const totals = new Map<number, number>();
  let n = 0;
  let header = true;
  for await (const l of createInterface({ input: createReadStream(truthPath, 'utf8'), crlfDelay: Infinity })) {
    if (header) {
      header = false;
      continue;
    }
    if (l === '') continue;
    // Truth line contract (truth.ts truthLine): `ledger_ids,bank_ids,category`, no quoting, ids pipe-joined and free of ',' and '|'.
    const [ledger = '', bank = '', c = ''] = l.split(',');
    const code = CAT_CODE.get(c as Category);
    if (code === undefined) throw new Error(`truth line ${n + 2}: unknown category "${c}"`);
    const i = n++;
    cat.set(i, code);
    totals.set(code, (totals.get(code) ?? 0) + 1);
    for (const [list, col] of [[ledger, 0], [bank, 1]] as const) {
      if (!list) continue;
      const ids = list.split('|');
      (col === 0 ? nLedger : nBank).set(i, ids.length);
      for (const id of ids) {
        if (idx.get(id) !== undefined) throw new Error(`truth line ${i + 2}: id ${id} already on another line`);
        idx.set(id, i * 2 + col);
      }
    }
    // The generator writes a duplicate unit as `l,b,exact` then `d,,duplicate` (generate.ts).
    if (code === DUPLICATE && (i === 0 || cat.get(i - 1) !== EXACT)) throw new Error(`truth line ${i + 2}: duplicate without its exact pair`);
  }
  const flags = new Uint8Array(n);

  /** The truth unit this match equals (copy: a duplicate copy stands in for its original), or null. */
  const hitOf = (ledger: string[], bank: string[]): { unit: number; copy: boolean } | null => {
    const size = ledger.length + bank.length;
    if (size === 0 || new Set([...ledger, ...bank]).size !== size) return null;
    const unitsOf = (ids: string[], col: number): number[] | null => {
      const us: number[] = [];
      for (const id of ids) {
        const v = idx.get(id);
        if (v === undefined || (v & 1) !== col) return null;
        us.push(v >> 1);
      }
      return us;
    };
    const lu = unitsOf(ledger, 0);
    const bu = unitsOf(bank, 1);
    if (!lu || !bu) return null;
    const one = (us: number[]): number | null => (us.length > 0 && us.every((u) => u === us[0]) ? us[0]! : null);
    const u = one([...lu, ...bu]);
    if (u !== null && MATCHABLE_CODE.has(cat.get(u)) && ledger.length === nLedger.get(u) && bank.length === nBank.get(u)) return { unit: u, copy: false };
    const d = one(lu);
    const o = one(bu);
    if (d !== null && o === d - 1 && cat.get(d) === DUPLICATE && ledger.length === nLedger.get(d) && bank.length === nBank.get(o)) return { unit: o, copy: true };
    return null;
  };

  const cats = new Map<number, { touching: number; correct: number; autoTouching: number; autoCorrect: number }>();
  for (const c of MATCHABLE_CODE) cats.set(c, { touching: 0, correct: 0, autoTouching: 0, autoCorrect: 0 });
  const count = { auto: 0, proposed: 0, validated: 0 } as Record<string, number>;
  const correctByStatus = { auto: 0, proposed: 0, validated: 0 } as Record<string, number>;
  const incorrectSamples: string[] = [];
  let duplicateCopyMatched = 0;

  if (!/^\d+$/.test(campaignId)) throw new Error(`invalid campaign id "${campaignId}"`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(
      `DECLARE acc_matches NO SCROLL CURSOR FOR
       SELECT m.status,
              coalesce(array_agg(t.external_id ORDER BY t.external_id) FILTER (WHERE t.side = 'ledger'), '{}') AS ledger,
              coalesce(array_agg(t.external_id ORDER BY t.external_id) FILTER (WHERE t.side = 'bank'), '{}') AS bank
       FROM matches m
       LEFT JOIN match_items mi ON mi.match_id = m.id AND mi.active
       LEFT JOIN transactions t ON t.id = mi.transaction_id
       WHERE m.campaign_id = ${campaignId} AND m.status IN ('auto', 'proposed', 'validated')
       GROUP BY m.id ORDER BY m.id`,
    );
    for (;;) {
      const { rows } = await client.query<{ status: string; ledger: string[]; bank: string[] }>('FETCH 20000 FROM acc_matches');
      if (rows.length === 0) break;
      for (const m of rows) {
        const auto = m.status === 'auto';
        count[m.status]!++;
        const touched = new Set<number>();
        for (const id of [...m.ledger, ...m.bank]) {
          const v = idx.get(id);
          if (v !== undefined) touched.add(v >> 1);
        }
        for (const u of touched) {
          const c = cat.get(u);
          const s = cats.get(c);
          if (s) {
            s.touching++;
            if (auto) s.autoTouching++;
          }
          if (c === AMBIGUOUS) flags[u]! |= auto ? F_AMBIGUOUS_ANY | F_AMBIGUOUS_AUTO : F_AMBIGUOUS_ANY;
          if (ORPHANS.has(c)) flags[u]! |= F_ORPHAN;
        }
        const hit = hitOf(m.ledger, m.bank);
        if (hit) {
          correctByStatus[m.status]!++;
          if (hit.copy) duplicateCopyMatched++;
          const s = cats.get(cat.get(hit.unit))!;
          s.correct++;
          flags[hit.unit]! |= F_FOUND;
          if (auto) {
            s.autoCorrect++;
            flags[hit.unit]! |= F_AUTO_FOUND;
          }
        } else if (incorrectSamples.length < 20) {
          const cs = [...touched].map((u) => CATEGORIES[cat.get(u)]);
          incorrectSamples.push(`${m.status}: ${m.ledger.join('|')} , ${m.bank.join('|')} [${cs.join(' ')}]`);
        }
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  const foundBy = new Map<number, { found: number; autoFound: number }>();
  let ambiguousAuto = 0;
  let ambiguousAny = 0;
  let orphans = 0;
  for (let u = 0; u < n; u++) {
    const f = flags[u]!;
    if (f === 0) continue;
    if (f & (F_FOUND | F_AUTO_FOUND)) {
      const c = cat.get(u);
      let x = foundBy.get(c);
      if (!x) foundBy.set(c, (x = { found: 0, autoFound: 0 }));
      if (f & F_FOUND) x.found++;
      if (f & F_AUTO_FOUND) x.autoFound++;
    }
    if (f & F_AMBIGUOUS_ANY) ambiguousAny++;
    if (f & F_AMBIGUOUS_AUTO) ambiguousAuto++;
    if (f & F_ORPHAN) orphans++;
  }

  const perCategory: Record<string, CategoryAccuracy> = {};
  let matchable = 0;
  let found = 0;
  let autoFound = 0;
  for (const c of MATCHABLE) {
    const code = CAT_CODE.get(c)!;
    const s = cats.get(code)!;
    const f = foundBy.get(code) ?? { found: 0, autoFound: 0 };
    const total = totals.get(code) ?? 0;
    matchable += total;
    found += f.found;
    autoFound += f.autoFound;
    perCategory[c] = {
      precision: ratio(s.correct, s.touching),
      recall: ratio(f.found, total),
      autoPrecision: ratio(s.autoCorrect, s.autoTouching),
      autoRecall: ratio(f.autoFound, total),
      found: f.found,
      autoFound: f.autoFound,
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
    ambiguousAutoMatched: ambiguousAuto,
    ambiguousMatched: ambiguousAny,
    orphanMatched: orphans,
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
