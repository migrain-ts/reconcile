export const CATEGORIES = [
  'exact',
  'amountDiff',
  'dateShift',
  'fuzzyLabel',
  'oneToMany',
  'ambiguous',
  'duplicate',
  'orphanLedger',
  'orphanBank',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const TRUTH_HEADER = 'ledger_ids,bank_ids,category\n';

/** One truth row: id lists are pipe-joined, empty string when none. */
export const truthLine = (ledgerIds: string[], bankIds: string[], cat: Category): string =>
  `${ledgerIds.join('|')},${bankIds.join('|')},${cat}\n`;
