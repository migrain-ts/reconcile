import { createHash } from 'node:crypto';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { similarity, type NormalizedTx } from '@reconcile/core';
import { normalizeRow, parseRecords, presets } from '@reconcile/ingest';
import { defaultMix, generateDataset, type GenConfig } from './generate.js';

const TOTAL = 20_000;
const CATEGORIES = [
  'exact',
  'amountDiff',
  'dateShift',
  'fuzzyLabel',
  'oneToMany',
  'ambiguous',
  'duplicate',
  'orphanLedger',
  'orphanBank',
];

const cfg = (seed: number, total = TOTAL): GenConfig => ({ seed, total, mix: defaultMix });
const sha = async (p: string) => createHash('sha256').update(await readFile(p)).digest('hex');

type Rec = Record<string, string>;
async function load(path: string, side: 'ledger' | 'bank') {
  const byId = new Map<string, { rec: Rec; tx: NormalizedTx }>();
  let errors = 0;
  let rows = 0;
  for await (const r of parseRecords(createReadStream(path), presets.csvFr)) {
    rows++;
    if ('error' in r) {
      errors++;
      continue;
    }
    const n = normalizeRow(r.record, presets.csvFr, side);
    if (!n.ok) {
      errors++;
      continue;
    }
    byId.set(r.record.id as string, { rec: r.record, tx: n.tx });
  }
  return { byId, errors, rows };
}
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;

let dir: string;
let a: Awaited<ReturnType<typeof generateDataset>>;
let b: Awaited<ReturnType<typeof generateDataset>>;
let c: Awaited<ReturnType<typeof generateDataset>>;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bench-gen-'));
  a = await generateDataset(cfg(1), join(dir, 'a'));
  b = await generateDataset(cfg(1), join(dir, 'b'));
  c = await generateDataset(cfg(2), join(dir, 'c'));
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('defaultMix', () => {
  it('sums to 1 with at least 25% non-exact', () => {
    const sum = Object.values(defaultMix).reduce((x, y) => x + y, 0);
    expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
    expect(1 - defaultMix.exact).toBeGreaterThanOrEqual(0.25);
  });
  it('rejects an invalid mix', async () => {
    await expect(
      generateDataset({ seed: 1, total: 10, mix: { ...defaultMix, exact: 0.9 } }, join(dir, 'bad')),
    ).rejects.toThrow(/mix/);
  });
});

describe('determinism', () => {
  it('same seed gives byte-identical files, different seed differs', async () => {
    for (const k of ['ledgerPath', 'bankPath', 'truthPath'] as const) {
      expect(await sha(a[k])).toBe(await sha(b[k]));
      expect(await sha(a[k])).not.toBe(await sha(c[k]));
    }
  });
});

describe('counts', () => {
  it('match produced rows and the requested total', async () => {
    expect(a.ledgerRows + a.bankRows).toBeGreaterThanOrEqual(TOTAL);
    expect(a.ledgerRows + a.bankRows).toBeLessThanOrEqual(TOTAL + 5);
    expect(Object.values(a.counts).reduce((x, y) => x + y, 0)).toBe(a.ledgerRows + a.bankRows);
    expect(Object.keys(a.counts).sort()).toEqual([...CATEGORIES].sort());
    const ledger = await load(a.ledgerPath, 'ledger');
    const bank = await load(a.bankPath, 'bank');
    expect(ledger.rows).toBe(a.ledgerRows);
    expect(bank.rows).toBe(a.bankRows);
  });
  it('category row fractions are close to the mix', () => {
    const total = a.ledgerRows + a.bankRows;
    for (const k of CATEGORIES) {
      const want = defaultMix[k as keyof typeof defaultMix];
      expect(Math.abs(a.counts[k]! / total - want)).toBeLessThan(0.02);
    }
  });
});

describe('files', () => {
  it('parse with csvFr without error, unique external ids, expected prefixes', async () => {
    const ledger = await load(a.ledgerPath, 'ledger');
    const bank = await load(a.bankPath, 'bank');
    expect(ledger.errors).toBe(0);
    expect(bank.errors).toBe(0);
    expect(ledger.byId.size).toBe(ledger.rows);
    expect(bank.byId.size).toBe(bank.rows);
    for (const id of ledger.byId.keys()) expect(id).toMatch(/^L\d{9}$/);
    for (const id of bank.byId.keys()) expect(id).toMatch(/^B\d{9}$/);
  });
  it('dates are within 2024-01..2025-12 (plus shift margin) and span many months', async () => {
    const ledger = await load(a.ledgerPath, 'ledger');
    const months = new Set<string>();
    for (const { tx } of ledger.byId.values()) months.add(tx.bookedOn.slice(0, 7));
    expect(months.size).toBeGreaterThanOrEqual(24);
    for (const m of months) expect(m >= '2023-12' && m <= '2026-01').toBe(true);
  });
  it('matching rows are not adjacent', async () => {
    const t = (await readFile(a.truthPath, 'utf8')).split('\n').slice(1).filter(Boolean);
    const ledgerOrder = (await readFile(a.ledgerPath, 'utf8')).split('\n').slice(1).map((l) => l.split(';')[0]);
    const bankOrder = (await readFile(a.bankPath, 'utf8')).split('\n').slice(1).map((l) => l.split(';')[0]);
    const lpos = new Map(ledgerOrder.map((x, i) => [x, i]));
    const bpos = new Map(bankOrder.map((x, i) => [x, i]));
    let same = 0;
    let n = 0;
    for (const line of t) {
      const [l, bk, cat] = line.split(',');
      if (cat !== 'exact' || !l || !bk) continue;
      n++;
      if (lpos.get(l) === bpos.get(bk)) same++;
    }
    expect(same / n).toBeLessThan(0.05);
  });
  it('JPY amounts are integers', async () => {
    for (const p of [a.ledgerPath, a.bankPath]) {
      const text = await readFile(p, 'utf8');
      let jpy = 0;
      for (const line of text.split('\n').slice(1)) {
        const f = line.split(';');
        if (f[2] === 'JPY') {
          jpy++;
          expect(f[1]).not.toContain(',');
        }
      }
      expect(jpy).toBeGreaterThan(0);
    }
  });
});

describe('truth', () => {
  it('has integrity and category semantics', async () => {
    const ledger = await load(a.ledgerPath, 'ledger');
    const bank = await load(a.bankPath, 'bank');
    const lines = (await readFile(a.truthPath, 'utf8')).split('\n');
    expect(lines[0]).toBe('ledger_ids,bank_ids,category');
    const rows = lines.slice(1).filter(Boolean);
    const seenL = new Map<string, string>();
    const seenB = new Map<string, string>();
    const stats: Record<string, number> = {};
    const fuzzySims: number[] = [];
    for (const line of rows) {
      const [lids, bids, cat] = line.split(',') as [string, string, string];
      expect(CATEGORIES).toContain(cat);
      stats[cat] = (stats[cat] ?? 0) + 1;
      const ls = lids ? lids.split('|') : [];
      const bs = bids ? bids.split('|') : [];
      for (const id of ls) {
        expect(ledger.byId.has(id)).toBe(true);
        // an id appears in two truth rows only through the duplicate linkage (never: dup has its own id)
        expect(seenL.has(id), `ledger ${id} reused`).toBe(false);
        seenL.set(id, cat);
      }
      for (const id of bs) {
        expect(bank.byId.has(id)).toBe(true);
        expect(seenB.has(id), `bank ${id} reused`).toBe(false);
        seenB.set(id, cat);
      }
      if (cat === 'exact' && ls.length === 1 && bs.length === 1) {
        const l = ledger.byId.get(ls[0]!)!.rec;
        const bk = bank.byId.get(bs[0]!)!.rec;
        for (const f of ['amount', 'currency', 'date', 'reference', 'counterparty', 'label']) {
          expect(bk[f]).toBe(l[f]);
        }
        expect(l.reference).not.toBe('');
      } else if (cat === 'amountDiff') {
        const l = ledger.byId.get(ls[0]!)!.tx;
        const bk = bank.byId.get(bs[0]!)!.tx;
        const d = Number(bk.amountMinor - l.amountMinor);
        expect(Math.abs(d)).toBeGreaterThanOrEqual(1);
        expect(Math.abs(d)).toBeLessThanOrEqual(100);
        expect(bk.bookedOn).toBe(l.bookedOn);
        expect(bk.referenceNorm).toBe(l.referenceNorm);
      } else if (cat === 'dateShift') {
        const l = ledger.byId.get(ls[0]!)!.tx;
        const bk = bank.byId.get(bs[0]!)!.tx;
        const d = Math.abs(day(bk.bookedOn) - day(l.bookedOn));
        expect(d).toBeGreaterThanOrEqual(1);
        expect(d).toBeLessThanOrEqual(3);
        expect(bk.amountMinor).toBe(l.amountMinor);
      } else if (cat === 'fuzzyLabel') {
        const l = ledger.byId.get(ls[0]!)!.tx;
        const bk = bank.byId.get(bs[0]!)!.tx;
        expect(bk.referenceNorm).toBe('');
        expect(l.referenceNorm).not.toBe('');
        expect(bk.amountMinor).toBe(l.amountMinor);
        expect(Math.abs(day(bk.bookedOn) - day(l.bookedOn))).toBeLessThanOrEqual(2);
        fuzzySims.push(similarity(l.labelNorm, bk.labelNorm));
      } else if (cat === 'oneToMany') {
        expect(ls.length).toBeGreaterThanOrEqual(2);
        expect(ls.length).toBeLessThanOrEqual(4);
        expect(bs.length).toBe(1);
        const sum = ls.reduce((s, id) => s + ledger.byId.get(id)!.tx.amountMinor, 0n);
        expect(bank.byId.get(bs[0]!)!.tx.amountMinor).toBe(sum);
      } else if (cat === 'ambiguous') {
        expect(ls.length).toBe(2);
        expect(bs.length).toBe(1);
        const [x, y] = ls.map((id) => ledger.byId.get(id)!.rec);
        expect({ ...x, id: '' }).toEqual({ ...y, id: '' });
      } else if (cat === 'duplicate') {
        expect(ls.length).toBe(1);
        expect(bs.length).toBe(0);
      } else if (cat === 'orphanLedger') {
        expect(bs.length).toBe(0);
      } else if (cat === 'orphanBank') {
        expect(ls.length).toBe(0);
      }
    }
    // every file row is covered by exactly one truth row
    expect(seenL.size).toBe(ledger.rows);
    expect(seenB.size).toBe(bank.rows);
    for (const cat of CATEGORIES) expect(stats[cat] ?? 0, cat).toBeGreaterThan(0);
    fuzzySims.sort((x, y) => x - y);
    expect(fuzzySims[Math.floor(fuzzySims.length / 2)]!).toBeGreaterThan(0.7);
  });
  it('duplicate rows are byte-identical copies of an exact ledger line (except id)', async () => {
    const lines = (await readFile(a.ledgerPath, 'utf8')).split('\n').slice(1).filter(Boolean);
    const rest = new Map<string, number>();
    for (const l of lines) {
      const k = l.slice(l.indexOf(';'));
      rest.set(k, (rest.get(k) ?? 0) + 1);
    }
    const twins = [...rest.values()].filter((n) => n >= 2).length;
    expect(twins).toBeGreaterThan(0);
  });
});

describe('scale', () => {
  it('keeps memory flat and reports throughput at 500k rows', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    gc();
    const before = process.memoryUsage().rss;
    let peak = before;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
    const t0 = performance.now();
    const r = await generateDataset(cfg(7, 500_000), join(dir, 'big'));
    const secs = (performance.now() - t0) / 1000;
    clearInterval(timer);
    peak = Math.max(peak, process.memoryUsage().rss);
    const rate = Math.round((r.ledgerRows + r.bankRows) / secs);
    console.log(`generator throughput: ${rate} rows/s (500k rows in ${secs.toFixed(2)}s), RSS delta ${((peak - before) / 1e6).toFixed(1)} MB`);
    expect(peak - before).toBeLessThan(100 * 1024 * 1024);
    expect(rate).toBeGreaterThan(50_000);
  }, 120_000);
});
