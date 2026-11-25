import { ApiError, DuplicateImport, type Side } from '@/api/client';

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

export const dateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' });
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
