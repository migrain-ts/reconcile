/**
 * Typed client for the Reconcile API (apps/api, Task 16). int8 ids and amounts stay strings (R6).
 * Response types are duplicated here on purpose: importing @reconcile/core's main entry would pull
 * node:crypto (normalize.ts) into the browser bundle. Rule sets come from the node-free @reconcile/core/rules.
 */

export type Side = 'ledger' | 'bank';
export type MatchStatus = 'auto' | 'proposed' | 'validated' | 'rejected';
/** Same values as @reconcile/core ANOMALY_TYPES (the anomalies.type CHECK constraint). */
export type AnomalyType = 'orphan_ledger' | 'orphan_bank' | 'duplicate' | 'amount_diff' | 'currency_diff' | 'date_gap' | 'ambiguous';
export type AnomalyStatus = 'open' | 'accepted' | 'dismissed';

export interface PageParams {
  /** Last id seen (keyset pagination). */
  cursor?: string;
  /** 1..500, API default 100. */
  limit?: number;
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Profile {
  id: string;
  name: string;
  profile: unknown;
  createdAt: string;
}
export interface Campaign {
  id: string;
  name: string;
  status: string;
  createdAt: string;
}
export interface CampaignDetail extends Campaign {
  ruleSet: unknown;
  latestRun: { id: string; status: string } | null;
}
export interface ImportRow {
  id: string;
  campaignId: string;
  side: Side;
  sha256: string;
  status: string;
  rowsCommitted: string;
  sourceProfileId: string | null;
  originalName: string | null;
  createdAt: string;
}
/** A line rejected by an import (parse or normalisation error). `lineNo` = record number, header excluded. */
export interface ImportErrorRow {
  id: string;
  lineNo: string | null;
  message: string;
  raw: string | null;
}
/** A job of a run that failed after its last attempt, with its last error. */
export interface FailedJob {
  id: string;
  phase: number;
  kind: string;
  attempts: number;
  error: string | null;
}
export interface RunProgress {
  runId: string;
  status: string;
  phases: { phase: number; kind: string; done: number; total: number; failed: number }[];
}
export interface MatchItem {
  transactionId: string;
  side: Side;
  active: boolean;
  externalId: string | null;
  amountMinor: string;
  currency: string;
  bookedOn: string;
}
export interface Match {
  id: string;
  status: MatchStatus;
  kind: string;
  pass: number;
  score: number;
  runId: string | null;
  createdAt: string;
  items: MatchItem[];
}
export interface Anomaly {
  id: string;
  type: AnomalyType;
  status: AnomalyStatus;
  runId: string | null;
  transactionIds: string[];
  details: unknown;
  note: string | null;
  resolvedAt: string | null;
  createdAt: string;
}
export interface Transaction {
  id: string;
  side: Side;
  externalId: string | null;
  amountMinor: string;
  currency: string;
  bookedOn: string;
  reference: string;
  counterparty: string;
  label: string;
  importId: string | null;
  matched: boolean;
}
export interface Report {
  imported: number;
  matched: number;
  unmatched: number;
  proposed: number;
  anomalies: Record<AnomalyType, number>;
  matchRate: number;
  durationMs: number | null;
}
export interface ReviewResult {
  id: string;
  status: string;
}

/** Any non-2xx response. `body` is the parsed JSON error body (`{ error, message, ... }`) or the raw text. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    const msg = (body as { message?: unknown } | null)?.message;
    super(typeof msg === 'string' ? msg : `HTTP ${status}`);
    this.name = 'ApiError';
  }
}

/** 409 `duplicate_import` on upload: this file was already imported for this campaign and side. */
export class DuplicateImport extends ApiError {
  readonly importId: string | null;
  constructor(body: unknown) {
    super(409, body);
    this.name = 'DuplicateImport';
    const id = (body as { importId?: unknown }).importId;
    this.importId = typeof id === 'string' ? id : null;
  }
}

type Query = Record<string, string | number | boolean | undefined>;

export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Injected for tests; defaults to the global EventSource. */
  EventSource?: typeof EventSource;
}

export const DEFAULT_API_URL = 'http://localhost:3000';

export function createApiClient(opts: ClientOptions = {}) {
  const base = (opts.baseUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));

  const url = (path: string, query: Query = {}): string => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
    const s = qs.toString();
    return `${base}${path}${s ? `?${s}` : ''}`;
  };

  async function request<T>(method: string, path: string, opt: { query?: Query; json?: unknown; body?: BodyInit } = {}): Promise<T> {
    const init: RequestInit = { method };
    if (opt.json !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(opt.json);
    } else if (opt.body !== undefined) {
      init.body = opt.body;
    }
    const res = await doFetch(url(path, opt.query), init);
    const text = res.status === 204 ? '' : await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // keep the raw text
    }
    if (!res.ok) throw new ApiError(res.status, body);
    return body as T;
  }

  const get = <T>(path: string, query?: Query) => request<T>('GET', path, { query });
  const post = <T>(path: string, json?: unknown) => request<T>('POST', path, { json });

  return {
    listProfiles: (p: PageParams = {}) => get<Page<Profile>>('/profiles', { ...p }),
    createProfile: (b: { name: string; profile: unknown }) => post<Profile>('/profiles', b),

    listCampaigns: (p: PageParams = {}) => get<Page<Campaign>>('/campaigns', { ...p }),
    getCampaign: (id: string) => get<CampaignDetail>(`/campaigns/${id}`),
    createCampaign: (b: { name: string; ruleSet?: unknown }) => post<Campaign>('/campaigns', b),

    listImports: (campaignId: string, p: PageParams = {}) => get<Page<ImportRow>>(`/campaigns/${campaignId}/imports`, { ...p }),
    async uploadImport(campaignId: string, u: { side: Side; profileId: string; file: Blob; fileName?: string }): Promise<ImportRow> {
      const form = new FormData();
      form.append('file', u.file, u.fileName ?? (u.file instanceof File ? u.file.name : 'upload'));
      try {
        return await request<ImportRow>('POST', `/campaigns/${campaignId}/imports`, {
          query: { side: u.side, profileId: u.profileId },
          body: form,
        });
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && (e.body as { error?: unknown } | undefined)?.error === 'duplicate_import') {
          throw new DuplicateImport(e.body);
        }
        throw e;
      }
    },
    listImportErrors: (importId: string, p: PageParams = {}) => get<Page<ImportErrorRow>>(`/imports/${importId}/errors`, { ...p }),
    retryImport: (id: string) => post<ImportRow>(`/imports/${id}/retry`),
    deleteImport: (id: string) => request<void>('DELETE', `/imports/${id}`),

    startRun: (campaignId: string) => post<{ runId: string }>(`/campaigns/${campaignId}/runs`),
    relaunch: (campaignId: string) => post<{ runId: string }>(`/campaigns/${campaignId}/relaunch`),
    listFailedJobs: (runId: string, p: PageParams = {}) => get<Page<FailedJob>>(`/runs/${runId}/failed-jobs`, { ...p }),
    /** SSE stream of `progress` events (data: RunProgress); the server ends it on a terminal status. */
    getProgress(runId: string): EventSource {
      const ES = opts.EventSource ?? globalThis.EventSource;
      return new ES(url(`/runs/${runId}/progress`));
    },

    listMatches: (campaignId: string, p: PageParams & { status?: MatchStatus } = {}) =>
      get<Page<Match>>(`/campaigns/${campaignId}/matches`, { ...p }),
    validateMatch: (id: string) => post<ReviewResult>(`/matches/${id}/validate`),
    rejectMatch: (id: string) => post<ReviewResult>(`/matches/${id}/reject`),

    listAnomalies: (campaignId: string, p: PageParams & { type?: AnomalyType; status?: AnomalyStatus } = {}) =>
      get<Page<Anomaly>>(`/campaigns/${campaignId}/anomalies`, { ...p }),
    resolveAnomaly: (id: string, b: { resolution: 'accepted' | 'dismissed'; note?: string }) =>
      post<ReviewResult>(`/anomalies/${id}/resolve`, b),

    /** `currency`: ISO 4217 code (e.g. EUR). */
    listTransactions: (campaignId: string, p: PageParams & { side?: Side; matched?: boolean; currency?: string } = {}) =>
      get<Page<Transaction>>(`/campaigns/${campaignId}/transactions`, { ...p }),

    getReport: (campaignId: string) => get<Report>(`/campaigns/${campaignId}/report`),
    /** Download link (streamed by the API; refused with 409 while the campaign is running). */
    exportUrl: (campaignId: string, format: 'csv' | 'json' = 'csv') => url(`/campaigns/${campaignId}/export`, { format }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export const api: ApiClient = createApiClient({ baseUrl: import.meta.env.VITE_API_URL || DEFAULT_API_URL });
