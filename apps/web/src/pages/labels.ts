import { ApiError, type AnomalyType, DuplicateImport, type Side } from '@/api/client';

/** French labels and formatters shared by the pages. */

export const SIDE_LABEL: Record<Side, string> = { ledger: 'Grand livre', bank: 'Relevé bancaire' };

export const IMPORT_STATUS: Record<string, { label: string; variant: 'outline' | 'secondary' | 'destructive' }> = {
  pending: { label: 'En attente', variant: 'outline' },
  running: { label: 'En cours', variant: 'secondary' },
  done: { label: 'Terminé', variant: 'secondary' },
  failed: { label: 'Échoué', variant: 'destructive' },
};

export const RUN_STATUS: Record<string, string> = {
  queued: 'En file d’attente',
  running: 'En cours',
  completed: 'Terminé',
  partial: 'Terminé avec des échecs',
  failed: 'Échoué',
};

/** Fixed phase plan of a run (packages/db planner.ts): 6 phases, some may have no job. */
export const PHASE_COUNT = 6;
export const PHASE_LABEL: Record<number, string> = {
  1: 'Correspondances exactes',
  2: 'Écarts tolérés, mois pairs',
  3: 'Écarts tolérés, mois impairs',
  4: 'Rapprochement approché, mois pairs',
  5: 'Rapprochement approché, mois impairs',
  6: 'Finalisation et anomalies',
};

const percent = new Intl.NumberFormat('fr-FR', { style: 'percent', maximumFractionDigits: 1 });
/** "90 %" (fr-FR), or null when there is nothing to divide (never "NaN %"). */
export function formatRate(part: number, whole: number): string | null {
  return whole > 0 ? percent.format(part / whole) : null;
}

/** Rate already computed by the API (report.matchRate, 0 for an empty campaign): "0 %", "90 %". */
export const formatPercent = (rate: number): string => percent.format(Number.isFinite(rate) ? rate : 0);

export const ANOMALY_LABEL: Record<AnomalyType, { label: string; hint: string }> = {
  orphan_ledger: { label: 'Écriture sans relevé', hint: 'Aucune ligne bancaire ne correspond à cette écriture.' },
  orphan_bank: { label: 'Ligne bancaire sans écriture', hint: 'Aucune écriture du grand livre ne correspond à cette ligne.' },
  duplicate: { label: 'Doublon', hint: 'La même opération apparaît deux fois du même côté.' },
  amount_diff: { label: 'Écart de montant', hint: 'Rapprochées, mais les montants diffèrent.' },
  currency_diff: { label: 'Devises différentes', hint: 'Même référence et même montant, dans deux devises.' },
  date_gap: { label: 'Écart de date', hint: 'Rapprochées, mais les dates diffèrent.' },
  ambiguous: { label: 'Plusieurs candidats', hint: 'Plusieurs correspondances possibles : à rapprocher à la main.' },
};

export const MATCH_KIND_LABEL: Record<string, string> = {
  one_to_one: 'Une écriture pour une ligne',
  one_to_many: 'Une écriture pour plusieurs lignes',
  many_to_one: 'Plusieurs écritures pour une ligne',
};

// ISO 4217 minor units, as @reconcile/core normalize.ts (default 2), not CLDR's display digits.
const MINOR_DIGITS: Record<string, number> = {};
for (const c of 'BYR BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' ')) MINOR_DIGITS[c] = 0;
for (const c of 'BHD IQD JOD KWD LYD OMR TND'.split(' ')) MINOR_DIGITS[c] = 3;
for (const c of 'CLF UYW'.split(' ')) MINOR_DIGITS[c] = 4;

/** "-1 284,50 €" from minor units kept as a string (R6). Display only: a double holds any realistic amount. */
export function formatAmount(amountMinor: string, currency: string): string {
  const digits = MINOR_DIGITS[currency] ?? 2;
  const value = Number(amountMinor) / 10 ** digits;
  try {
    return new Intl.NumberFormat('fr-FR', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  } catch {
    return `${new Intl.NumberFormat('fr-FR', { minimumFractionDigits: digits }).format(value)} ${currency}`;
  }
}

/** Run duration: "850 ms", "12 s", "1 min 12 s", "1 h 05 min". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

export const dateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' });
/** A YYYY-MM-DD booking date, read as a calendar day (no time zone shift). */
export const formatDay = (ymd: string): string => dateFmt.format(new Date(`${ymd}T12:00:00`));
export const dateTimeFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
export const intFmt = new Intl.NumberFormat('fr-FR');

/** API error codes (`code`, else `error`) in plain French. */
const MESSAGES: Record<string, string> = {
  imports_pending: 'Des imports ne sont pas terminés. Attendez leur fin, ou réessayez ou supprimez les imports en échec.',
  RUN_ALREADY_ACTIVE: 'Un rapprochement est déjà en cours pour cette campagne.',
  INVALID_TRANSITION: 'La campagne n’est pas prête : importez au moins un grand livre et un relevé bancaire, puis attendez la fin des imports.',
  FILE_MISSING: 'Le fichier d’origine n’est plus disponible : supprimez cet import et importez le fichier à nouveau.',
  CAMPAIGN_RUNNING: 'La campagne est en cours de rapprochement : réessayez une fois le rapprochement terminé.',
  IMPORT_NOT_FAILED: 'Seul un import en échec peut être réessayé ou supprimé.',
  IMPORT_MATCHED: 'Cet import a des transactions rapprochées : il ne peut pas être supprimé.',
  MATCH_REJECTED: 'Ce rapprochement a déjà été rejeté : il ne peut plus être validé. Actualisez la page.',
  ANOMALY_ALREADY_RESOLVED: 'Cette anomalie a déjà été traitée avec une autre décision. Actualisez la page.',
  RUN_ACTIVE: 'Une exécution est en cours : la revue reprendra à sa fin.',
  campaign_running: 'La campagne est en cours de rapprochement : réessayez une fois le rapprochement terminé.',
  conflict: 'Action refusée : la campagne est en cours de rapprochement ou déjà terminée.',
  payload_too_large: 'Ce fichier est trop volumineux.',
  bad_request: 'La demande a été refusée : vérifiez les champs saisis.',
  not_found: 'Élément introuvable : il a peut-être été supprimé.',
};

export function errorMessage(e: unknown): string {
  if (e instanceof DuplicateImport) {
    return `Ce fichier a déjà été importé pour ce côté de la campagne${e.importId ? ` (import n° ${e.importId})` : ''}. Choisissez un autre fichier.`;
  }
  if (e instanceof ApiError) {
    const b = (e.body ?? {}) as { code?: string; error?: string };
    return (b.code && MESSAGES[b.code]) || (b.error && MESSAGES[b.error]) || `Le serveur a refusé l’action (erreur ${e.status}).`;
  }
  return 'Impossible de joindre l’API Reconcile. Vérifiez qu’elle est démarrée, puis réessayez.';
}
