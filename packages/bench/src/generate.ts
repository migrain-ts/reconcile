/**
 * Synthetic dataset generator with ground truth.
 *
 * Output (in outDir): ledger.csv, bank.csv (ingest `csvFr` profile, importable unmodified), truth.csv
 * (`ledger_ids,bank_ids,category`, ids pipe-joined, empty when none).
 *
 * Category semantics (each is matchable by the engine pass shown; `total` and `mix` count ROWS):
 *
 * | category     | rows        | construction                                                                    | pass |
 * |--------------|-------------|---------------------------------------------------------------------------------|------|
 * | exact        | 1L + 1B     | same non-empty unique reference, amount, currency, date, counterparty, label     | 1    |
 * | amountDiff   | 1L + 1B     | same reference/currency/date, bank amount = ledger +/- 1..100 minor units       | 2    |
 * | dateShift    | 1L + 1B     | same reference/amount/currency, bank date shifted by 1..3 days                   | 2    |
 * | fuzzyLabel   | 1L + 1B     | bank reference empty, same amount/currency, date +/- 0..2 d, noisy bank label    | 3    |
 * | oneToMany    | 2..4L + 1B  | bank amount = sum of the ledger lines (same counterparty/date, no references)    | 3    |
 * | ambiguous    | 2L + 1B     | two identical ledger lines (no reference) and one bank line matching both        | none |
 * | duplicate    | 2L + 1B     | an exact pair + a copy of the ledger line (new id); truth: exact pair + dup row  | 1    |
 * | orphanLedger | 1L          | unique reference, no counterpart                                                 | -    |
 * | orphanBank   | 1B          | unique reference, no counterpart                                                 | -    |
 *
 * `counts[category]` = rows produced by units of that category (a duplicate unit's 3 rows count as `duplicate`).
 * Unit probabilities are the mix fractions divided by the mean rows per unit, so row fractions follow the mix.
 * When fewer rows remain than a unit may produce, 1-row orphan units fill up: the total is exact.
 *
 * Determinism: only seeded mulberry32 generators are used (no clock, no Math.random); same seed => same bytes.
 *
 * Memory: rows are streamed to disk with backpressure. To scramble file order (matching rows must not be
 * adjacent) without a global shuffle, ledger and bank lines go through a bounded reorder buffer
 * (REORDER_WINDOW lines): each new line replaces a randomly chosen buffered line, which is the one written;
 * the remainder is Fisher-Yates shuffled at the end. A line is therefore displaced by up to ~a few windows.
 */
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { presets } from '@reconcile/ingest';
import { CATEGORIES, TRUTH_HEADER, truthLine, type Category } from './truth.js';

export { CATEGORIES } from './truth.js';

export interface GenConfig {
  seed: number;
  /** total rows across both files */
  total: number;
  mix: Record<Category, number>;
  currencies?: string[];
}

export const defaultMix: Record<Category, number> = {
  exact: 0.55,
  amountDiff: 0.06,
  dateShift: 0.06,
  fuzzyLabel: 0.14,
  oneToMany: 0.04,
  ambiguous: 0.01,
  duplicate: 0.03,
  orphanLedger: 0.055,
  orphanBank: 0.055,
};

export interface GenResult {
  ledgerPath: string;
  bankPath: string;
  truthPath: string;
  counts: Record<string, number>;
  ledgerRows: number;
  bankRows: number;
}

const REORDER_WINDOW = 10_000;
const FLUSH_CHARS = 1 << 17;
const MEAN_ROWS: Record<Category, number> = {
  exact: 2, amountDiff: 2, dateShift: 2, fuzzyLabel: 2, oneToMany: 4, ambiguous: 3, duplicate: 3,
  orphanLedger: 1, orphanBank: 1,
};
const MAX_ROWS: Record<Category, number> = {
  exact: 2, amountDiff: 2, dateShift: 2, fuzzyLabel: 2, oneToMany: 5, ambiguous: 3, duplicate: 3,
  orphanLedger: 1, orphanBank: 1,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Buffered file sink with backpressure and an optional bounded reorder window. */
class Sink {
  private buf = '';
  private win: string[] = [];
  private pending: Promise<unknown> | null = null;
  constructor(
    private readonly stream: WriteStream,
    private readonly rnd: () => number,
    private readonly windowSize: number,
  ) {}
  /** Writes a header line, bypassing the reorder window. */
  raw(s: string): void {
    this.out(s);
  }
  /** `line` must end with '\n'. */
  add(line: string): void {
    if (this.windowSize === 0) return this.out(line);
    if (this.win.length < this.windowSize) {
      this.win.push(line);
      return;
    }
    const i = (this.rnd() * this.windowSize) | 0;
    const old = this.win[i]!;
    this.win[i] = line;
    this.out(old);
  }
  private out(s: string): void {
    this.buf += s;
    if (this.buf.length >= FLUSH_CHARS) this.flush();
  }
  private flush(): void {
    if (this.buf === '') return;
    const ok = this.stream.write(this.buf);
    this.buf = '';
    if (!ok && !this.pending) {
      this.pending = once(this.stream, 'drain').then(() => {
        this.pending = null;
      });
    }
  }
  get blocked(): boolean {
    return this.pending !== null;
  }
  /** Await when the stream asked for a pause. */
  async ready(): Promise<void> {
    if (this.pending) await this.pending;
  }
  async close(): Promise<void> {
    const w = this.win;
    for (let i = w.length - 1; i > 0; i--) {
      const j = (this.rnd() * (i + 1)) | 0;
      const t = w[i]!;
      w[i] = w[j]!;
      w[j] = t;
    }
    for (const l of w) this.out(l);
    this.win = [];
    this.flush();
    await this.ready();
    this.stream.end();
    await once(this.stream, 'close');
  }
}

// ---- dates -----------------------------------------------------------------------------------------------------
const DAY0 = -10;
const DATES: string[] = [];
for (let i = DAY0; i <= 741; i++) {
  const d = new Date(Date.UTC(2024, 0, 1 + i));
  const p = (n: number) => String(n).padStart(2, '0');
  DATES.push(`${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`);
}
const ds = (day: number) => DATES[day - DAY0]!;

// ---- amounts ---------------------------------------------------------------------------------------------------
function fmt(minor: number, exp: number): string {
  const neg = minor < 0;
  const m = neg ? -minor : minor;
  const int = exp === 0 ? m : Math.floor(m / 100);
  let s = String(int);
  if (s.length > 3) {
    let out = '';
    for (let i = s.length; i > 0; i -= 3) out = s.slice(Math.max(0, i - 3), i) + (out ? ' ' + out : '');
    s = out;
  }
  if (exp !== 0) {
    const c = m % 100;
    s += ',' + (c < 10 ? '0' : '') + c;
  }
  return neg ? '-' + s : s;
}

// ---- vocabulary ------------------------------------------------------------------------------------------------
const SYL = [
  'BA', 'BE', 'BI', 'BO', 'CA', 'CHE', 'CO', 'DA', 'DE', 'DI', 'DU', 'FA', 'FI', 'GA', 'GO', 'HA', 'JO', 'KA',
  'LA', 'LE', 'LI', 'LO', 'MA', 'ME', 'MI', 'MO', 'NA', 'NE', 'NI', 'NO', 'PA', 'PE', 'PI', 'PO', 'RA', 'RE',
  'RI', 'RO', 'SA', 'SE', 'SI', 'SO', 'TA', 'TE', 'TI', 'TO', 'VA', 'VE', 'VI', 'ZA', 'ZO', 'LÉ', 'MÉ', 'CÔ',
  'RÈ', 'TÉ', 'SSE', 'RAN', 'TON', 'MAR', 'BER', 'LUC', 'DEL', 'FOR',
];
const SUFFIX = ['', '', '', ' SARL', ' SAS', ' GMBH', ' LTD', ' SA', ' & CIE'];
const TYPES = ['VIR SEPA', 'PRLV', 'CB', 'FACT', 'REGLT', 'CHQ'];

function vocabulary(rnd: () => number, n: number, withSuffix: boolean): string[] {
  const set = new Set<string>();
  while (set.size < n) {
    let w = '';
    const k = 2 + ((rnd() * 3) | 0);
    for (let i = 0; i < k; i++) w += SYL[(rnd() * SYL.length) | 0];
    if (withSuffix) w += SUFFIX[(rnd() * SUFFIX.length) | 0];
    set.add(w);
  }
  return [...set];
}

// ---- main ------------------------------------------------------------------------------------------------------
export async function generateDataset(cfg: GenConfig, outDir: string): Promise<GenResult> {
  validate(cfg);
  await mkdir(outDir, { recursive: true });
  const ledgerPath = join(outDir, 'ledger.csv');
  const bankPath = join(outDir, 'bank.csv');
  const truthPath = join(outDir, 'truth.csv');

  const rnd = mulberry32(cfg.seed);
  const ledger = new Sink(createWriteStream(ledgerPath), mulberry32(cfg.seed ^ 0x1234abcd), REORDER_WINDOW);
  const bank = new Sink(createWriteStream(bankPath), mulberry32(cfg.seed ^ 0x5678ef01), REORDER_WINDOW);
  const truth = new Sink(createWriteStream(truthPath), rnd, 0);
  const c = presets.csvFr.columns;
  const header = [c.externalId, c.amount, c.currency, c.bookedOn, c.reference, c.counterparty, c.label].join(';') + '\n';
  ledger.raw(header);
  bank.raw(header);
  truth.raw(TRUTH_HEADER);

  const names = vocabulary(rnd, 3000, true);
  const words = vocabulary(rnd, 2500, false).map((w) => w.toLowerCase());
  const currencies = cfg.currencies?.length ? cfg.currencies : ['EUR', 'USD', 'GBP', 'CHF', 'JPY'];
  const cw = cfg.currencies?.length ? null : [0.8, 0.88, 0.94, 0.98, 1];

  // unit selection: probability ~ fraction / mean rows per unit
  const weights = CATEGORIES.map((k) => cfg.mix[k] / MEAN_ROWS[k]);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const cum: number[] = [];
  weights.reduce((acc, w, i) => (cum[i] = acc + w / wsum), 0);

  const counts: Record<string, number> = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
  let li = 0;
  let bi = 0;
  let refNo = 0;
  let produced = 0;

  const lid = () => 'L' + String(++li).padStart(9, '0');
  const bid = () => 'B' + String(++bi).padStart(9, '0');
  const pick = (a: string[]) => a[(rnd() * a.length) | 0]!;
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const row = (id: string, amt: string, cur: string, day: number, ref: string, cp: string, label: string) =>
    `${id};${amt};${cur};${ds(day)};${ref};${cp};${label}\n`;

  function currency(): { cur: string; exp: number } {
    let cur: string;
    if (cw) {
      const x = rnd();
      cur = currencies[cw.findIndex((t) => x < t)]!;
    } else {
      cur = rnd() < 0.7 ? currencies[0]! : currencies[(rnd() * currencies.length) | 0]!;
    }
    return { cur, exp: cur === 'JPY' ? 0 : 2 };
  }
  /** log-normal-ish amount in minor units; `mu` shifts the scale, `neg` allows refunds (~5%). */
  function amount(exp: number, mu: number, neg: boolean): number {
    const major = Math.min(500_000, Math.max(1, Math.round(Math.exp(mu + 1.7 * gauss()))));
    const m = exp === 0 ? major * 110 : major * 100 + ((rnd() * 100) | 0);
    return neg && rnd() < 0.05 ? -m : m;
  }
  const newRef = () => 'R' + String(++refNo).padStart(9, '0');
  const label = (cp: string) =>
    `${TYPES[(rnd() * TYPES.length) | 0]} ${cp} ${pick(words)} ${pick(words)} ${1000 + ((rnd() * 9000) | 0)}`;

  function noisy(l: string, day: number): string {
    let s = l;
    const nOps = rnd() < 0.4 ? 2 : 1;
    const first = (rnd() * 6) | 0;
    for (let n = 0; n < nOps; n++) {
      const op = (first + n * (1 + ((rnd() * 5) | 0))) % 6;
      if (op === 0) s = `CARTE ${ds(day).slice(0, 2)}/${ds(day).slice(3, 5)} ${s}`;
      else if (op === 1) s = rnd() < 0.7 ? s.toLowerCase() : s.toUpperCase();
      else if (op === 2) {
        const i = 1 + ((rnd() * (s.length - 3)) | 0);
        s = rnd() < 0.5 ? s.slice(0, i) + s[i + 1] + s[i] + s.slice(i + 2) : s.slice(0, i) + s.slice(i + 1);
      } else if (op === 3) s = s.slice(0, Math.ceil(s.length * (0.75 + 0.2 * rnd())));
      else if (op === 4) {
        const t = s.split(' ');
        const a = (rnd() * t.length) | 0;
        const b = (rnd() * t.length) | 0;
        [t[a], t[b]] = [t[b]!, t[a]!];
        s = t.join(' ');
      } else s = s.replace(/e/i, 'é');
    }
    return s.replace(/[;"\r\n]/g, ' ');
  }

  const unit: Record<Category, () => number> = {
    exact() {
      const { cur, exp } = currency();
      const a = fmt(amount(exp, 4.8, true), exp);
      const day = (rnd() * 731) | 0;
      const ref = newRef();
      const cp = pick(names);
      const lb = label(cp);
      const l = lid();
      const b = bid();
      ledger.add(row(l, a, cur, day, ref, cp, lb));
      bank.add(row(b, a, cur, day, ref, cp, lb));
      truth.add(truthLine([l], [b], 'exact'));
      return 2;
    },
    amountDiff() {
      const { cur, exp } = currency();
      const m = amount(exp, 4.8, true);
      const d = 1 + ((rnd() * 100) | 0);
      const bm = m + (m < 0 ? -d : d);
      const day = (rnd() * 731) | 0;
      const ref = newRef();
      const cp = pick(names);
      const lb = label(cp);
      const l = lid();
      const b = bid();
      ledger.add(row(l, fmt(m, exp), cur, day, ref, cp, lb));
      bank.add(row(b, fmt(bm, exp), cur, day, ref, cp, lb));
      truth.add(truthLine([l], [b], 'amountDiff'));
      return 2;
    },
    dateShift() {
      const { cur, exp } = currency();
      const a = fmt(amount(exp, 4.8, true), exp);
      const day = (rnd() * 731) | 0;
      const sh = (1 + ((rnd() * 3) | 0)) * (rnd() < 0.5 ? -1 : 1);
      const ref = newRef();
      const cp = pick(names);
      const lb = label(cp);
      const l = lid();
      const b = bid();
      ledger.add(row(l, a, cur, day, ref, cp, lb));
      bank.add(row(b, a, cur, day + sh, ref, cp, lb));
      truth.add(truthLine([l], [b], 'dateShift'));
      return 2;
    },
    fuzzyLabel() {
      const { cur, exp } = currency();
      const a = fmt(amount(exp, 4.8, true), exp);
      const day = (rnd() * 731) | 0;
      const sh = ((rnd() * 3) | 0) * (rnd() < 0.5 ? -1 : 1);
      const cp = pick(names);
      const lb = label(cp);
      const bcp = rnd() < 0.6 ? cp : rnd() < 0.5 ? cp.toLowerCase() : cp.slice(0, cp.length - 1);
      const l = lid();
      const b = bid();
      ledger.add(row(l, a, cur, day, newRef(), cp, lb));
      bank.add(row(b, a, cur, day + sh, '', bcp, noisy(lb, day + sh)));
      truth.add(truthLine([l], [b], 'fuzzyLabel'));
      return 2;
    },
    oneToMany() {
      const { cur, exp } = currency();
      const n = 2 + ((rnd() * 3) | 0);
      const day = (rnd() * 731) | 0;
      const cp = pick(names);
      const ids: string[] = [];
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const m = amount(exp, 4.0, false);
        sum += m;
        const l = lid();
        ids.push(l);
        ledger.add(row(l, fmt(m, exp), cur, day, '', cp, `FACT ${cp} ${pick(words)} ${1000 + ((rnd() * 9000) | 0)}`));
      }
      const b = bid();
      bank.add(row(b, fmt(sum, exp), cur, day, '', cp, `VIR SEPA ${cp} ${pick(words)}`));
      truth.add(truthLine(ids, [b], 'oneToMany'));
      return n + 1;
    },
    ambiguous() {
      const { cur, exp } = currency();
      const a = fmt(amount(exp, 4.8, false), exp);
      const day = (rnd() * 731) | 0;
      const cp = pick(names);
      const lb = label(cp);
      const l1 = lid();
      const l2 = lid();
      const b = bid();
      ledger.add(row(l1, a, cur, day, '', cp, lb));
      ledger.add(row(l2, a, cur, day, '', cp, lb));
      bank.add(row(b, a, cur, day, '', cp, lb));
      truth.add(truthLine([l1, l2], [b], 'ambiguous'));
      return 3;
    },
    duplicate() {
      const { cur, exp } = currency();
      const a = fmt(amount(exp, 4.8, true), exp);
      const day = (rnd() * 731) | 0;
      const ref = newRef();
      const cp = pick(names);
      const lb = label(cp);
      const l = lid();
      const d = lid();
      const b = bid();
      ledger.add(row(l, a, cur, day, ref, cp, lb));
      ledger.add(row(d, a, cur, day, ref, cp, lb));
      bank.add(row(b, a, cur, day, ref, cp, lb));
      truth.add(truthLine([l], [b], 'exact'));
      truth.add(truthLine([d], [], 'duplicate'));
      return 3;
    },
    orphanLedger() {
      const { cur, exp } = currency();
      const cp = pick(names);
      const l = lid();
      ledger.add(row(l, fmt(amount(exp, 4.8, true), exp), cur, (rnd() * 731) | 0, newRef(), cp, label(cp)));
      truth.add(truthLine([l], [], 'orphanLedger'));
      return 1;
    },
    orphanBank() {
      const { cur, exp } = currency();
      const cp = pick(names);
      const b = bid();
      bank.add(row(b, fmt(amount(exp, 4.8, true), exp), cur, (rnd() * 731) | 0, newRef(), cp, label(cp)));
      truth.add(truthLine([], [b], 'orphanBank'));
      return 1;
    },
  };

  while (produced < cfg.total) {
    const remaining = cfg.total - produced;
    let cat: Category;
    const x = rnd();
    cat = CATEGORIES[cum.findIndex((t) => x < t)] ?? 'exact';
    if (MAX_ROWS[cat] > remaining) cat = li <= bi ? 'orphanLedger' : 'orphanBank';
    const n = unit[cat]();
    counts[cat]! += n;
    produced += n;
    if (ledger.blocked || bank.blocked || truth.blocked) await Promise.all([ledger.ready(), bank.ready(), truth.ready()]);
  }

  await Promise.all([ledger.close(), bank.close(), truth.close()]);
  return { ledgerPath, bankPath, truthPath, counts, ledgerRows: li, bankRows: bi };
}

function validate(cfg: GenConfig): void {
  if (!Number.isInteger(cfg.total) || cfg.total < 1) throw new Error('invalid total');
  let sum = 0;
  for (const k of CATEGORIES) {
    const v = cfg.mix[k];
    if (typeof v !== 'number' || !(v >= 0)) throw new Error(`invalid mix: ${k}`);
    sum += v;
  }
  if (Math.abs(sum - 1) > 1e-9) throw new Error(`invalid mix: fractions sum to ${sum}, expected 1`);
}
