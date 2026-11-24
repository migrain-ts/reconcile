import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  bucketOf,
  computeDedupKey,
  currencyExponent,
  normalizeReference,
  normalizeText,
  parseAmount,
  parseDate,
} from './normalize.js';

describe('currencyExponent', () => {
  it('knows common currencies', () => {
    expect(currencyExponent('EUR')).toBe(2);
    expect(currencyExponent('USD')).toBe(2);
    expect(currencyExponent('GBP')).toBe(2);
    expect(currencyExponent('CHF')).toBe(2);
    expect(currencyExponent('JPY')).toBe(0);
    expect(currencyExponent('KRW')).toBe(0);
    expect(currencyExponent('BHD')).toBe(3);
    expect(currencyExponent('KWD')).toBe(3);
    expect(currencyExponent('TND')).toBe(3);
  });
  it('covers the full ISO 4217 list', () => {
    const zero = 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' ');
    const three = 'BHD IQD JOD KWD LYD OMR TND'.split(' ');
    const two = 'UYU XCG CUC HRK EUR USD GBP CHF CAD AUD CNY INR BRL MXN ZAR SEK NOK DKK PLN CZK HUF TRY AED SAR'.split(' ');
    for (const c of zero) expect(currencyExponent(c)).toBe(0);
    for (const c of three) expect(currencyExponent(c)).toBe(3);
    for (const c of two) expect(currencyExponent(c)).toBe(2);
    expect(currencyExponent('CLF')).toBe(4);
    expect(currencyExponent('UYW')).toBe(4);
  });
  it('throws on unknown code', () => {
    expect(() => currencyExponent('XXX1')).toThrow();
    expect(() => currencyExponent('eur')).toThrow();
  });
});

describe('parseAmount', () => {
  it('parses french format', () => {
    expect(parseAmount('1 234,56', { decimalSeparator: ',', thousandSeparator: ' ' }, 'EUR')).toBe(123456n);
  });
  it('JPY exponent 0', () => {
    expect(parseAmount('1234', { decimalSeparator: '.' }, 'JPY')).toBe(1234n);
  });
  it('BHD exponent 3', () => {
    expect(parseAmount('1.234', { decimalSeparator: '.' }, 'BHD')).toBe(1234n);
  });
  it('parentheses negative', () => {
    expect(parseAmount('(12.50)', { decimalSeparator: '.', negativeParentheses: true }, 'USD')).toBe(-1250n);
  });
  it('pads and handles minus sign', () => {
    expect(parseAmount('-12.5', { decimalSeparator: '.' }, 'EUR')).toBe(-1250n);
    expect(parseAmount('7', { decimalSeparator: '.' }, 'EUR')).toBe(700n);
  });
  it('is exact beyond float precision', () => {
    expect(parseAmount('90071992547409.93', { decimalSeparator: '.' }, 'EUR')).toBe(9007199254740993n);
  });
  it('throws on too many decimals', () => {
    expect(() => parseAmount('12.505', { decimalSeparator: '.' }, 'EUR')).toThrow();
    expect(() => parseAmount('12.5', { decimalSeparator: '.' }, 'JPY')).toThrow();
  });
  it('negative with thousand separator, -0, 1-digit BHD fraction', () => {
    expect(parseAmount('-1 234,56', { decimalSeparator: ',', thousandSeparator: ' ' }, 'EUR')).toBe(-123456n);
    expect(parseAmount('-0', { decimalSeparator: '.' }, 'EUR')).toBe(0n);
    expect(parseAmount('1.5', { decimalSeparator: '.' }, 'BHD')).toBe(1500n);
  });
  it('throws when sign and parentheses are combined', () => {
    const o = { decimalSeparator: '.', negativeParentheses: true } as const;
    expect(() => parseAmount('(-12.50)', o, 'USD')).toThrow();
    expect(() => parseAmount('-(12.50)', o, 'USD')).toThrow();
  });
  it('throws on garbage', () => {
    expect(() => parseAmount('abc', { decimalSeparator: '.' }, 'EUR')).toThrow();
    expect(() => parseAmount('', { decimalSeparator: '.' }, 'EUR')).toThrow();
  });
});

describe('parseDate', () => {
  it('parses all formats', () => {
    expect(parseDate('2025-01-31', 'YYYY-MM-DD')).toBe('2025-01-31');
    expect(parseDate('31/01/2025', 'DD/MM/YYYY')).toBe('2025-01-31');
    expect(parseDate('01/31/2025', 'MM/DD/YYYY')).toBe('2025-01-31');
    expect(parseDate('31.01.2025', 'DD.MM.YYYY')).toBe('2025-01-31');
  });
  it('leap day', () => {
    expect(parseDate('29/02/2024', 'DD/MM/YYYY')).toBe('2024-02-29');
    expect(() => parseDate('29/02/2025', 'DD/MM/YYYY')).toThrow();
  });
  it('throws on nonexistent date', () => {
    expect(() => parseDate('2025-02-30', 'YYYY-MM-DD')).toThrow();
    expect(() => parseDate('2025-13-01', 'YYYY-MM-DD')).toThrow();
    expect(() => parseDate('nope', 'YYYY-MM-DD')).toThrow();
  });
});

describe('text normalisation', () => {
  it('normalizeText', () => {
    expect(normalizeText('  Café-Du  MARCHÉ ')).toBe('cafe du marche');
    expect(normalizeText('')).toBe('');
  });
  it('keeps non-Latin combining marks', () => {
    expect(normalizeText('が')).not.toBe(normalizeText('か'));
    expect(normalizeText('ば')).not.toBe(normalizeText('は'));
    expect(normalizeReference('が')).not.toBe(normalizeReference('か'));
    expect(normalizeText('कि')).not.toBe(normalizeText('की'));
    expect(normalizeText('Café-Du')).toBe('cafe du');
  });
  it('keeps non-Latin letters', () => {
    expect(normalizeText('Магазин Ромашка')).toBe('магазин ромашка');
    expect(normalizeText('Магазин')).not.toBe(normalizeText('Аптека'));
    expect(normalizeReference('Платёж-12')).not.toBe('12');
    expect(normalizeReference('Платёж-12')).not.toBe(normalizeReference('Заказ-12'));
  });
  it('normalizeReference', () => {
    expect(normalizeReference('fr-76/ab 12')).toBe('FR76AB12');
    expect(normalizeReference('')).toBe('');
  });
});

describe('bucketOf', () => {
  it('in range and stable', () => {
    fc.assert(
      fc.property(fc.string(), fc.bigInt({ min: -(2n ** 62n), max: 2n ** 62n }), (c, a) => {
        const b = bucketOf(c, a, 64);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThan(64);
        expect(bucketOf(c, a, 64)).toBe(b);
      }),
    );
  });
});

describe('bucketOf validation', () => {
  it('throws on non-positive or non-integer buckets', () => {
    expect(() => bucketOf('EUR', 1n, 0)).toThrow();
    expect(() => bucketOf('EUR', 1n, -1)).toThrow();
    expect(() => bucketOf('EUR', 1n, 1.5)).toThrow();
  });
});

describe('computeDedupKey', () => {
  const base = {
    side: 'bank' as const,
    externalId: null,
    amountMinor: 100n,
    currency: 'EUR',
    bookedOn: '2025-01-01',
    referenceNorm: 'A',
    counterpartyNorm: 'b',
    labelNorm: 'c',
  };
  it('is sha1 hex, deterministic, field-sensitive', () => {
    const k = computeDedupKey(base);
    expect(k).toMatch(/^[0-9a-f]{40}$/);
    expect(computeDedupKey({ ...base })).toBe(k);
    expect(computeDedupKey({ ...base, amountMinor: 101n })).not.toBe(k);
    expect(computeDedupKey({ ...base, side: 'ledger' })).not.toBe(k);
  });
  it('field boundaries are unambiguous', () => {
    const a = computeDedupKey({ ...base, referenceNorm: 'ab', counterpartyNorm: 'c' });
    const b = computeDedupKey({ ...base, referenceNorm: 'a', counterpartyNorm: 'bc' });
    expect(a).not.toBe(b);
  });
});
