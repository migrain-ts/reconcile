import {
  bucketOf,
  computeDedupKey,
  normalizeReference,
  normalizeText,
  parseAmount,
  parseDate,
  type NormalizedTx,
  type Side,
} from '@reconcile/core';
import type { SourceProfile } from './profile.js';

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type NormalizeResult = { ok: true; tx: NormalizedTx } | { ok: false; error: string };

export function normalizeRow(
  record: Record<string, string>,
  profile: SourceProfile,
  side: Side,
  buckets = 64,
): NormalizeResult {
  try {
    const col = profile.columns;
    const get = (name?: string) => (name ? (record[name] ?? '').trim() : '');

    const currency = (get(col.currency) || profile.defaultCurrency || '').toUpperCase();
    if (!currency) return { ok: false, error: 'missing currency' };

    const rawAmount = get(col.amount);
    if (!rawAmount) return { ok: false, error: `missing amount (column "${col.amount}")` };
    let amountMinor: bigint;
    try {
      amountMinor = parseAmount(
        rawAmount,
        { decimalSeparator: profile.decimalSeparator, thousandSeparator: profile.thousandSeparator },
        currency,
      );
    } catch (e) {
      return { ok: false, error: `invalid amount "${rawAmount}": ${reason(e)}` };
    }
    if (profile.signConvention === 'invert') amountMinor = -amountMinor;

    const rawDate = get(col.bookedOn);
    if (!rawDate) return { ok: false, error: `missing date (column "${col.bookedOn}")` };
    let bookedOn: string;
    try {
      bookedOn = parseDate(rawDate, profile.dateFormat);
    } catch (e) {
      return { ok: false, error: `invalid date "${rawDate}": ${reason(e)}` };
    }

    const partial = {
      side,
      externalId: get(col.externalId) || null,
      amountMinor,
      currency,
      bookedOn,
      referenceNorm: normalizeReference(get(col.reference)),
      counterpartyNorm: normalizeText(get(col.counterparty)),
      labelNorm: normalizeText(get(col.label)),
    };
    return {
      ok: true,
      tx: {
        ...partial,
        bucket: bucketOf(currency, amountMinor, buckets),
        dedupKey: computeDedupKey(partial),
      },
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
