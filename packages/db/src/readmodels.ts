import type { AnomalyType } from '@reconcile/core';
import type { Pool, PoolClient } from 'pg';

/**
 * Read models of the API (apps/api): keyset pages ordered by id (`cursor` = last id seen, exclusive),
 * every one an index range (migration 005; plans in docs/ARCHITECTURE.md, "api / listing query
 * plans"). int8 ids and amounts are returned as strings (R6). Callers ask for `limit + 1` rows to
 * know whether a next page exists.
 */
type Db = Pool | PoolClient;

export interface RunProgress {
  runId: string;
  status: string;
  phases: { phase: number; kind: string; done: number; total: number; failed: number }[];
}

/** Run status + job counts per phase (jobs_run_idx). null if the run does not exist. */
export async function runProgress(db: Db, runId: string): Promise<RunProgress | null> {
  const { rows } = await db.query(
    `SELECT r.status, j.phase, j.kind, count(j.id)::int AS total,
            (count(*) FILTER (WHERE j.status = 'done'))::int AS done,
            (count(*) FILTER (WHERE j.status = 'failed'))::int AS failed
     FROM campaign_runs r LEFT JOIN jobs j ON j.run_id = r.id
     WHERE r.id = $1 GROUP BY r.status, j.phase, j.kind ORDER BY j.phase`,
    [runId],
  );
  if (!rows[0]) return null;
  return {
    runId,
    status: rows[0].status,
    phases: rows
      .filter((r) => r.phase !== null)
      .map((r) => ({ phase: r.phase, kind: r.kind, done: r.done, total: r.total, failed: r.failed })),
  };
}

export interface MatchItemRow {
  transactionId: string;
  side: 'ledger' | 'bank';
  active: boolean;
  externalId: string | null;
  amountMinor: string;
  currency: string;
  bookedOn: string;
}

export interface MatchRow {
  id: string;
  status: 'auto' | 'proposed' | 'validated' | 'rejected';
  kind: string;
  pass: number;
  score: number;
  runId: string | null;
  createdAt: string;
  items: MatchItemRow[];
}

/**
 * One page of a campaign's matches with their items (inactive ones included: a rejected match keeps
 * its pair), ledger items first. matches (campaign_id, [status,] id), then match_items_match_idx and
 * one transactions PK probe per item. The correlated `LATERAL (... OFFSET 0)` forces that probe: on
 * tables without statistics (a run just filled match_items) a plain join was planned as a hash join
 * over a seq scan of transactions PER MATCH (5000-match page of a 12k-row campaign: 5.6 s, quadratic).
 */
export async function matchesPage(
  db: Db,
  campaignId: string,
  opts: { status?: string; cursor?: string; limit: number },
): Promise<MatchRow[]> {
  const params: unknown[] = [campaignId];
  let where = 'm.campaign_id = $1';
  if (opts.status) where += ` AND m.status = $${params.push(opts.status)}`;
  if (opts.cursor) where += ` AND m.id > $${params.push(opts.cursor)}`;
  const { rows } = await db.query(
    `SELECT m.id, m.status, m.kind, m.pass, m.score, m.run_id, m.created_at, it.items
     FROM (SELECT * FROM matches m WHERE ${where} ORDER BY m.id LIMIT $${params.push(opts.limit)}) m
     CROSS JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object(
                'transactionId', t.id::text, 'side', mi.side, 'active', mi.active, 'externalId', t.external_id,
                'amountMinor', t.amount_minor::text, 'currency', t.currency, 'bookedOn', to_char(t.booked_on, 'YYYY-MM-DD'))
              ORDER BY mi.side DESC, t.id), '[]') AS items
       FROM match_items mi
       CROSS JOIN LATERAL (SELECT * FROM transactions t WHERE t.id = mi.transaction_id OFFSET 0) t
       WHERE mi.match_id = m.id) it
     ORDER BY m.id`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    kind: r.kind,
    pass: r.pass,
    score: r.score,
    runId: r.run_id,
    createdAt: r.created_at.toISOString(),
    items: r.items,
  }));
}

export interface TransactionRow {
  id: string;
  side: 'ledger' | 'bank';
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

/**
 * R22: matched = in an active item of an `auto` or `validated` match (proposed counts as unmatched).
 * OFFSET 0 keeps it a correlated SubPlan: one match_items_active_tx_uq probe (+ matches PK) per row.
 * Without it the planner hashed the whole match_items x matches join per request.
 */
export const MATCHED_SQL = `EXISTS (SELECT 1 FROM match_items mi JOIN matches m ON m.id = mi.match_id
  WHERE mi.transaction_id = t.id AND mi.active AND m.status IN ('auto', 'validated') OFFSET 0)`;

/**
 * One page of a campaign's transactions. Each side is a range of transactions_campaign_side_idx
 * (campaign_id, side, id); without a side filter the two side ranges are merged (UNION ALL of two
 * ordered, limited scans -> Merge Append), so no residual filter on side. `matched` is a per-row
 * probe filter: the range is read until the page fills; `currency` is a plain residual filter on the
 * same range (same cost profile: rows are read until the page fills).
 * Each branch orders by (campaign_id, side, id), equal to id order there (both are constants), so
 * only that index yields the order without a sort. With `ORDER BY id`, for a campaign holding most of
 * the table the planner walked the primary key and filtered on side: imports cluster ids by side, so
 * the first bank page read the whole ledger range first (100k rows removed at 200k).
 */
export async function transactionsPage(
  db: Db,
  campaignId: string,
  opts: { side?: 'ledger' | 'bank'; matched?: boolean; currency?: string; cursor?: string; limit: number },
): Promise<TransactionRow[]> {
  const params: unknown[] = [campaignId];
  const cursor = opts.cursor ? ` AND t.id > $${params.push(opts.cursor)}` : '';
  // Like `matched`, a residual filter on each side range (no index has currency right after side).
  const currency = opts.currency ? ` AND t.currency = $${params.push(opts.currency)}` : '';
  const matched = opts.matched === undefined ? '' : ` AND ${opts.matched ? '' : 'NOT '}${MATCHED_SQL}`;
  const limit = `$${params.push(opts.limit)}`;
  if (opts.side && opts.side !== 'ledger' && opts.side !== 'bank') throw new RangeError(`invalid side ${String(opts.side)}`);
  const branch = (side: 'ledger' | 'bank') => // literal, from the two allowed values only
    `(SELECT t.* FROM transactions t WHERE t.campaign_id = $1 AND t.side BETWEEN '${side}' AND '${side}'${cursor}${currency}${matched} ORDER BY t.side, t.id LIMIT ${limit})`;
  const from = opts.side ? branch(opts.side) : `${branch('ledger')} UNION ALL ${branch('bank')}`;
  const { rows } = await db.query(
    `SELECT t.id, t.side, t.external_id, t.amount_minor::text AS amount_minor, t.currency,
            to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on, t.reference_norm, t.counterparty_norm, t.label_norm,
            t.import_id, ${opts.matched === undefined ? MATCHED_SQL : String(opts.matched)} AS matched
     FROM (${from}) t ORDER BY t.id LIMIT ${limit}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    side: r.side,
    externalId: r.external_id,
    amountMinor: r.amount_minor,
    currency: r.currency,
    bookedOn: r.booked_on,
    reference: r.reference_norm,
    counterparty: r.counterparty_norm,
    label: r.label_norm,
    importId: r.import_id,
    matched: r.matched,
  }));
}

export interface AnomalyRow {
  id: string;
  type: AnomalyType;
  status: 'open' | 'accepted' | 'dismissed';
  runId: string | null;
  transactionIds: string[];
  details: unknown;
  note: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

/**
 * One page of a campaign's anomalies: anomalies (campaign_id, [type,] id). `status` (the review queue
 * asks for `open`) is a residual filter on that range: no index has status, and open anomalies are
 * the bulk of a campaign's (only the reviewed ones are not), so few rows are skipped.
 */
export async function anomaliesPage(
  db: Db,
  campaignId: string,
  opts: { type?: AnomalyType; status?: AnomalyRow['status']; cursor?: string; limit: number },
): Promise<AnomalyRow[]> {
  const params: unknown[] = [campaignId];
  let where = 'campaign_id = $1';
  if (opts.type) where += ` AND type = $${params.push(opts.type)}`;
  if (opts.status) where += ` AND status = $${params.push(opts.status)}`;
  if (opts.cursor) where += ` AND id > $${params.push(opts.cursor)}`;
  const { rows } = await db.query(
    `SELECT id, type, status, run_id, transaction_ids::text[] AS transaction_ids, details, note, resolved_at, created_at
     FROM anomalies WHERE ${where} ORDER BY id LIMIT $${params.push(opts.limit)}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    runId: r.run_id,
    transactionIds: r.transaction_ids,
    details: r.details,
    note: r.note,
    resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  }));
}
