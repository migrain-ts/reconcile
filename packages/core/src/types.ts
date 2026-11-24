export type Side = 'ledger' | 'bank';

/** Values of `anomalies.type` (CHECK constraint in 001_init.sql). */
export const ANOMALY_TYPES = [
  'orphan_ledger',
  'orphan_bank',
  'duplicate',
  'amount_diff',
  'currency_diff',
  'date_gap',
  'ambiguous',
] as const;
export type AnomalyType = (typeof ANOMALY_TYPES)[number];

export interface NormalizedTx {
  side: Side;
  externalId: string | null;
  amountMinor: bigint;
  currency: string;
  bookedOn: string; // YYYY-MM-DD
  referenceNorm: string;
  counterpartyNorm: string;
  labelNorm: string;
  dedupKey: string;
  bucket: number;
}
