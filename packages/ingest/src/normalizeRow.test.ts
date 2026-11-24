import { describe, expect, it } from 'vitest';
import { bucketOf, computeDedupKey } from '@reconcile/core';
import { normalizeRow, presets, sourceProfileSchema, type SourceProfile } from './index.js';

const fr = presets.csvFr;
const base = { id: 'A1', amount: '1 234,56', currency: 'EUR', date: '31.12.2025', reference: 'inv-001', counterparty: 'Société Générale', label: 'Paiement Facture' };

describe('normalizeRow', () => {
  it('csvFr: 1 234,56;EUR;31.12.2025', () => {
    const r = normalizeRow(base, fr, 'bank');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tx.amountMinor).toBe(123456n);
    expect(r.tx.bookedOn).toBe('2025-12-31');
    expect(r.tx.currency).toBe('EUR');
    expect(r.tx.side).toBe('bank');
    expect(r.tx.externalId).toBe('A1');
    expect(r.tx.referenceNorm).toBe('INV001');
    expect(r.tx.counterpartyNorm).toBe('societe generale');
    expect(r.tx.labelNorm).toBe('paiement facture');
    expect(r.tx.bucket).toBe(bucketOf('EUR', 123456n, 64));
    const { dedupKey, bucket, ...rest } = r.tx;
    expect(dedupKey).toBe(computeDedupKey(rest));
    expect(bucket).toBeGreaterThanOrEqual(0);
  });

  it('abc amount -> ok:false', () => {
    const r = normalizeRow({ ...base, amount: 'abc' }, fr, 'bank');
    expect(r.ok).toBe(false);
  });

  it('invert flips sign', () => {
    const p: SourceProfile = { ...fr, signConvention: 'invert' };
    const r = normalizeRow(base, p, 'ledger');
    expect(r.ok && r.tx.amountMinor).toBe(-123456n);
  });

  it('currency from defaultCurrency, else error', () => {
    const { currency: _c, ...noCur } = base;
    expect(normalizeRow(noCur, fr, 'bank')).toEqual({ ok: false, error: 'missing currency' });
    const r = normalizeRow(noCur, { ...fr, defaultCurrency: 'CHF' }, 'bank');
    expect(r.ok && r.tx.currency).toBe('CHF');
  });

  it('missing/invalid date and missing amount -> ok:false, never throws', () => {
    expect(normalizeRow({ ...base, date: '2025-12-31' }, fr, 'bank').ok).toBe(false);
    expect(normalizeRow({ ...base, date: '' }, fr, 'bank').ok).toBe(false);
    const { amount: _a, ...noAmt } = base;
    expect(normalizeRow(noAmt, fr, 'bank').ok).toBe(false);
    expect(normalizeRow({ ...base, currency: 'ZZZ' }, fr, 'bank').ok).toBe(false);
  });

  it('empty optional fields stay empty, externalId null; custom buckets', () => {
    const r = normalizeRow({ amount: '1,00', currency: 'EUR', date: '01.01.2026' }, fr, 'bank', 8);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.tx.externalId).toBeNull();
    expect(r.tx.referenceNorm).toBe('');
    expect(r.tx.bucket).toBe(bucketOf('EUR', 100n, 8));
  });

  it('csvUs and ndjson presets with dotted/indexed columns', () => {
    const us = normalizeRow({ id: '9', amount: '1,234.50', currency: 'USD', date: '12/31/2025' }, presets.csvUs, 'bank');
    expect(us.ok && us.tx.amountMinor).toBe(123450n);
    expect(us.ok && us.tx.bookedOn).toBe('2025-12-31');
    const p: SourceProfile = { ...presets.ndjson, columns: { amount: 'a.b', bookedOn: 'd', reference: 'meta.ref' }, defaultCurrency: 'EUR' };
    const r = normalizeRow({ 'a.b': '2.5', d: '2026-01-02', 'meta.ref': 'x-1' }, p, 'ledger');
    expect(r.ok && r.tx.amountMinor).toBe(250n);
    expect(r.ok && r.tx.referenceNorm).toBe('X1');
  });
});

describe('normalizeRow messages / schema defaults', () => {
  it('names mapped column and wraps parse failures', () => {
    const p = { ...fr, columns: { ...fr.columns, amount: 'montant' } };
    expect(normalizeRow({ currency: 'EUR', date: '01.01.2026' }, p, 'bank')).toEqual({
      ok: false,
      error: 'missing amount (column "montant")',
    });
    const a = normalizeRow({ ...base, amount: 'abc' }, fr, 'bank');
    expect(!a.ok && a.error).toMatch(/^invalid amount "abc": /);
    const d = normalizeRow({ ...base, date: '2025-12-31' }, fr, 'bank');
    expect(!d.ok && d.error).toMatch(/^invalid date "2025-12-31": /);
  });

  it('csv config defaults for format csv', () => {
    const { csv: _c, ...noCsv } = presets.csvFr;
    expect(sourceProfileSchema.parse(noCsv).csv).toEqual({ delimiter: ',', hasHeader: true, encoding: 'utf-8' });
    expect(sourceProfileSchema.parse({ ...noCsv, format: 'ndjson' }).csv).toBeUndefined();
  });
});

describe('sourceProfileSchema', () => {
  it('accepts presets and rejects missing amount/bookedOn', () => {
    for (const p of Object.values(presets)) expect(sourceProfileSchema.safeParse(p).success).toBe(true);
    const bad = { ...presets.csvFr, columns: { bookedOn: 'date' } };
    expect(sourceProfileSchema.safeParse(bad).success).toBe(false);
    const bad2 = { ...presets.csvFr, columns: { amount: 'amount' } };
    expect(sourceProfileSchema.safeParse(bad2).success).toBe(false);
  });
});
