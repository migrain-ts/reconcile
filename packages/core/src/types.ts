export type Side = 'ledger' | 'bank';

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
