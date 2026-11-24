import { createHash } from 'node:crypto';
import type { NormalizedTx } from './types.js';

// ISO 4217 minor-unit exponents. Default is 2; listed here are the exceptions plus common 2-digit codes.
const ZERO = 'BYR BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF';
const THREE = 'BHD IQD JOD KWD LYD OMR TND';
const FOUR = 'CLF UYW';
const TWO =
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY COP CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UZS VES WST XCD YER ZAR ZMW ZWG UYU XCG CUC HRK VED ZWL SLL LTL LVL EEK MRO STD VEF BOV CHE CHW MXV USN COU';

const EXPONENTS = new Map<string, number>();
for (const [list, exp] of [
  [TWO, 2],
  [ZERO, 0],
  [THREE, 3],
  [FOUR, 4],
] as const) {
  for (const c of list.split(' ')) EXPONENTS.set(c, exp);
}

export function currencyExponent(code: string): number {
  const e = EXPONENTS.get(code);
  if (e === undefined) throw new Error(`Unknown currency code: ${code}`);
  return e;
}

export function parseAmount(
  input: string,
  opts: { decimalSeparator: '.' | ','; thousandSeparator?: string; negativeParentheses?: boolean },
  currency: string,
): bigint {
  const exp = currencyExponent(currency);
  let s = input.trim();
  let negative = false;
  if (opts.negativeParentheses && s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
    if (s.startsWith('-') || s.startsWith('+')) throw new Error(`Ambiguous sign: ${input}`);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (opts.thousandSeparator) s = s.split(opts.thousandSeparator).join('');
  if (opts.thousandSeparator === ' ') s = s.replace(/[\u00a0\u202f]/g, '');
  const sep = opts.decimalSeparator;
  const parts = s.split(sep);
  if (parts.length > 2) throw new Error(`Invalid amount: ${input}`);
  const intPart = parts[0] ?? '';
  const fracPart = parts[1] ?? '';
  if (!/^\d+$/.test(intPart) || (parts.length === 2 && !/^\d+$/.test(fracPart))) {
    throw new Error(`Invalid amount: ${input}`);
  }
  if (fracPart.length > exp) throw new Error(`Too many decimals for ${currency}: ${input}`);
  const minor = BigInt(intPart + fracPart.padEnd(exp, '0'));
  return negative ? -minor : minor;
}

const DATE_RES = {
  'YYYY-MM-DD': { re: /^(\d{4})-(\d{2})-(\d{2})$/, order: [0, 1, 2] },
  'DD/MM/YYYY': { re: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: [2, 1, 0] },
  'MM/DD/YYYY': { re: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: [2, 0, 1] },
  'DD.MM.YYYY': { re: /^(\d{2})\.(\d{2})\.(\d{4})$/, order: [2, 1, 0] },
} as const;

export function parseDate(
  input: string,
  format: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'DD.MM.YYYY',
): string {
  const { re, order } = DATE_RES[format];
  const m = re.exec(input.trim());
  if (!m) throw new Error(`Invalid date "${input}" for format ${format}`);
  const g = [m[1]!, m[2]!, m[3]!];
  const y = Number(g[order[0]]);
  const mo = Number(g[order[1]]);
  const d = Number(g[order[2]]);
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (mo < 1 || mo > 12 || d < 1 || d > dim[mo - 1]!) throw new Error(`Nonexistent date: ${input}`);
  const p = (n: number, w: number) => String(n).padStart(w, '0');
  return `${p(y, 4)}-${p(mo, 2)}-${p(d, 2)}`;
}

export function normalizeText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

export function normalizeReference(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, '');
}

export function bucketOf(currency: string, amountMinor: bigint, buckets: number): number {
  if (!Number.isInteger(buckets) || buckets <= 0) throw new Error(`Invalid bucket count: ${buckets}`);
  const h = createHash('sha1').update(`${currency}|${amountMinor.toString()}`).digest();
  return h.readUInt32BE(0) % buckets;
}

export function computeDedupKey(t: Omit<NormalizedTx, 'dedupKey' | 'bucket'>): string {
  const fields = [
    t.side,
    t.externalId ?? '',
    t.amountMinor.toString(),
    t.currency,
    t.bookedOn,
    t.referenceNorm,
    t.counterpartyNorm,
    t.labelNorm,
  ];
  return createHash('sha1').update(JSON.stringify(fields)).digest('hex');
}
