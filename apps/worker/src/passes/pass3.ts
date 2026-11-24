import { parseRuleSet, scoreCandidate, type NormalizedTx, type RuleSet, type Side } from '@reconcile/core';
import type { Job } from '@reconcile/db';
import type { PoolClient } from 'pg';
import type { JobContext } from '../runtime.js';
import { assignBlock, cmpId, searchGroups } from './assign.js';
import { inJobTransaction } from './sql.js';

/**
 * Pass 3 (fuzzy, TypeScript) of one month. Residue = transactions not in an active match_item
 * (after passes 1 and 2). Phase safety, parity (planner.ts): pass3 jobs of one phase have months of
 * equal parity, i.e. a whole calendar month (>= 28 days >= 2w, w = fuzzy.dateWindowDays <= 14) lies
 * between them. A job reads and writes only ledgers of its own month [m0, m1) and banks of
 * [m0 - w, m1 + w); for the same-phase month m2 >= m1 + 28 days, m1 + w <= m2 - w, so the bank
 * ranges of two concurrent jobs are disjoint and neither job reads a row the other may write: no
 * lock, no conflict on match_items_active_tx_uq. Adjacent months run in different phases
 * (barrier), so a bank taken by the earlier phase is simply excluded by the later one.
 *
 * Ledger residue of the month, streamed by a server-side cursor ordered (currency, booked_on, id).
 * Planner guard (sql.ts): `NOT EXISTS (... OFFSET 0)` = one probe of match_items_active_tx_uq per row.
 */
export const LEDGER_CURSOR_SQL = `
SELECT t.id, t.amount_minor, t.currency, t.booked_on::text AS d, t.reference_norm, t.counterparty_norm, t.label_norm
FROM transactions t
WHERE t.campaign_id = $1 AND t.side = 'ledger'
  AND t.booked_on >= $2::date AND t.booked_on < ($2::date + interval '1 month')::date
  AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
ORDER BY t.currency, t.booked_on, t.id`;

/** Bank residue of one currency, booked_on in [$3, $4] (inclusive), via transactions_pass2_idx. */
export const BANK_WINDOW_SQL = `
SELECT t.id, t.amount_minor, t.currency, t.booked_on::text AS d, t.reference_norm, t.counterparty_norm, t.label_norm
FROM transactions t
WHERE t.campaign_id = $1 AND t.side = 'bank' AND t.currency = $2
  AND t.booked_on >= $3::date AND t.booked_on <= $4::date
  AND NOT EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active OFFSET 0)
ORDER BY t.booked_on, t.id`;

/** One statement per block: match ids drawn in order, then matches and their items. */
const INSERT_MATCHES_SQL = `
WITH g AS MATERIALIZED (
  SELECT nextval('matches_id_seq') AS id, ord, score, status, kind
  FROM (SELECT * FROM unnest($4::real[], $5::text[], $6::text[]) WITH ORDINALITY AS u(score, status, kind, ord) ORDER BY ord) s
), m AS (
  INSERT INTO matches (id, campaign_id, run_id, job_id, pass, score, status, kind)
  SELECT id, $1, $2, $3, 3, score, status, kind FROM g
)
INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
SELECT g.id, i.tx, $1, i.side, true
FROM unnest($7::bigint[], $8::bigint[], $9::text[]) AS i(ord, tx, side) JOIN g ON g.ord = i.ord`;

const INSERT_ANOMALIES_SQL = `
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
SELECT $1, $2, $3, 'ambiguous', ARRAY(SELECT jsonb_array_elements_text(a->'ids')::bigint), a->'details'
FROM unnest($4::jsonb[]) WITH ORDINALITY AS u(a, ord) ORDER BY ord`;

/** Ledger rows fetched per cursor round trip; a block is extended to the end of its last day. */
const PAGE = 1000;
/** Fixed score of an exact-sum group match (1:N / N:1), as pass 2's 0.9 (R8): proposed by default. */
export const GROUP_SCORE = 0.9;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])-01$/;
const DAY_MS = 86_400_000;
const dayOf = (d: string): number => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const dayStr = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);

type Fuzzy = RuleSet['passes']['fuzzy'];
interface Row extends NormalizedTx {
  id: string;
  day: number;
  used?: boolean;
  blocked?: boolean;
}
interface DbRow {
  id: string;
  amount_minor: string;
  currency: string;
  d: string;
  reference_norm: string;
  counterparty_norm: string;
  label_norm: string;
}
interface NewMatch {
  score: number;
  status: 'auto' | 'proposed';
  kind: 'one_to_one' | 'one_to_many' | 'many_to_one';
  ledgers: Row[];
  banks: Row[];
}

const toRow = (r: DbRow, side: Side): Row => ({
  id: r.id,
  side,
  externalId: null,
  amountMinor: BigInt(r.amount_minor),
  currency: r.currency,
  bookedOn: r.d,
  referenceNorm: r.reference_norm,
  counterpartyNorm: r.counterparty_norm,
  labelNorm: r.label_norm,
  dedupKey: '',
  bucket: 0,
  day: dayOf(r.d),
});

/**
 * Largest |ledger - bank| amount delta (minor units) that can still reach proposeScore: every other
 * component is at most 1, so the amount component must be >= need. Null when any delta can
 * (need <= 0). Rounded up (+1): a safe pre-filter, scoreCandidate decides exactly.
 */
export function amountBound(f: Fuzzy): bigint | null {
  const w = f.weights;
  const total = w.amount + w.date + w.reference + w.counterparty + w.label;
  if (w.amount <= 0) return null;
  const need = (f.proposeScore * total - (total - w.amount)) / w.amount;
  if (need <= 0) return null;
  return BigInt(Math.max(-1, Math.ceil(f.amountScaleMinor * (1 - need)) + 1));
}

function statusOf(score: number, f: Fuzzy): NewMatch['status'] | null {
  return score >= f.autoAcceptScore ? 'auto' : score >= f.proposeScore ? 'proposed' : null;
}

const sortIds = (ids: Iterable<string>): string[] => [...new Set(ids)].sort(cmpId);

/** Rows of `rows` (sorted by amount, then id) with amount in [lo, hi]: binary search for lo. */
function amountRange(rows: Row[], lo: bigint, hi: bigint): Row[] {
  let a = 0;
  let b = rows.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (rows[mid]!.amountMinor < lo) a = mid + 1;
    else b = mid;
  }
  const out: Row[] = [];
  for (let i = a; i < rows.length && rows[i]!.amountMinor <= hi; i++) out.push(rows[i]!);
  return out;
}

/** Group keys of a row: 'r:' reference / 'c:' counterparty, non-empty only (see sharesKey). */
function keysOf(r: Row): string[] {
  const out: string[] = [];
  if (r.referenceNorm) out.push(`r:${r.referenceNorm}`);
  if (r.counterpartyNorm) out.push(`c:${r.counterpartyNorm}`);
  return out;
}

function keyIndex(rows: Row[]): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows) for (const k of keysOf(r)) (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  return m;
}

/** Available rows of `idx` sharing a key with `t`, within w days, by (day, id). */
function keyPool(idx: Map<string, Row[]>, t: Row, w: number): Row[] {
  const out = new Set<Row>();
  for (const k of keysOf(t)) {
    for (const r of idx.get(k) ?? []) if (!r.used && !r.blocked && Math.abs(r.day - t.day) <= w) out.add(r);
  }
  return sortRows(out);
}

const sortRows = (rows: Iterable<Row>): Row[] => [...rows].sort((a, b) => a.day - b.day || cmpId(a.id, b.id));

/** Bind parameters checked like pass 2: month 'YYYY-MM-01'. */
function monthOf(job: Job): string {
  const { month } = job.params as { month: unknown };
  if (typeof month !== 'string' || !MONTH.test(month)) throw new Error(`invalid month ${String(month)} (want YYYY-MM-01)`);
  return month;
}

/**
 * Job `pass3`, params `{ month }`. One job transaction (inJobTransaction: planner guard, per-job
 * advisory lock): delete this job's previous auto/proposed matches (validated/rejected ones are
 * kept) and its anomalies, then stream the month's ledger residue by cursor, block by block:
 * a block = >= PAGE ledger rows of one currency, extended to whole days. Banks of the block's
 * window [first day - w, last day + w] come from a sliding window per currency (each bank day is
 * read once; rows matched by this job are dropped from it in memory).
 * Per block: 1:1 candidates (same currency, |days| <= w, |amount delta| <= amountBound), more than
 * maxBlockSize for a ledger -> oversized (anomaly, no match for that ledger); pairs scoring >=
 * proposeScore go to assignBlock; then exact-sum groups on what is left (1:N ledger targets, then
 * N:1 bank targets with the block's ledgers as pool). Status by score (auto >= autoAcceptScore,
 * proposed >= proposeScore). Ambiguities become 'ambiguous' anomalies (job_id, run_id).
 * Memory: the cursor page, one block and the bank window; never the whole month.
 */
export async function runPass3(
  { pool, logger }: JobContext,
  job: Job,
): Promise<{ auto: number; proposed: number; ambiguous: number; oversizedBlocks: number }> {
  const month = monthOf(job);
  const run = await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1 AND campaign_id = $2', [
    job.runId,
    job.campaignId,
  ]);
  if (!run.rows[0]) throw new Error(`run ${job.runId} of campaign ${job.campaignId} not found`);
  const f = parseRuleSet(run.rows[0].rule_snapshot).passes.fuzzy;
  const w = f.dateWindowDays;
  const bound = amountBound(f);
  const out = { auto: 0, proposed: 0, ambiguous: 0, oversizedBlocks: 0 };
  const t0 = performance.now();

  await inJobTransaction(pool, job.id, async (c: PoolClient) => {
    await c.query(`DELETE FROM matches WHERE job_id = $1 AND status IN ('auto', 'proposed')`, [job.id]);
    await c.query(`DELETE FROM anomalies WHERE job_id = $1`, [job.id]);
    await c.query(`DECLARE pass3_ledger NO SCROLL CURSOR FOR ${LEDGER_CURSOR_SQL}`, [job.campaignId, month]);

    let winCur: string | null = null;
    let win: Row[] = [];
    let hi = -Infinity;
    /** Sliding bank window of `cur` covering [lo, to]: fetch only days after the last fetched one. */
    const slide = async (cur: string, lo: number, to: number): Promise<void> => {
      if (cur !== winCur) [winCur, win, hi] = [cur, [], -Infinity];
      const from = Math.max(hi + 1, lo);
      if (from <= to) {
        const r = await c.query(BANK_WINDOW_SQL, [job.campaignId, cur, dayStr(from), dayStr(to)]);
        for (const row of r.rows as DbRow[]) win.push(toRow(row, 'bank'));
        hi = to;
      }
      win = win.filter((b) => b.day >= lo && !b.used);
    };

    const processBlock = async (ledgers: Row[]): Promise<void> => {
      await slide(ledgers[0]!.currency, ledgers[0]!.day - w, ledgers[ledgers.length - 1]!.day + w);
      const banks = win.filter((b) => !b.blocked);
      const byAmount = bound === null ? banks : [...banks].sort((a, b) => (a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : cmpId(a.id, b.id)));
      const ledgerById = new Map(ledgers.map((l) => [l.id, l]));
      const bankById = new Map(banks.map((b) => [b.id, b]));
      const matches: NewMatch[] = [];
      const anomalies: { ids: string[]; details: object }[] = [];
      const addMatch = (score: number, kind: NewMatch['kind'], ls: Row[], bs: Row[]): void => {
        const status = statusOf(score, f);
        if (!status) return;
        for (const r of [...ls, ...bs]) r.used = true;
        matches.push({ score, status, kind, ledgers: ls, banks: bs });
        out[status]++;
      };

      // 1:1 candidates.
      const pairs = [];
      for (const l of ledgers) {
        const cands = (bound === null ? byAmount : amountRange(byAmount, l.amountMinor - bound, l.amountMinor + bound)).filter(
          (b) => Math.abs(b.day - l.day) <= w,
        );
        if (cands.length > f.maxBlockSize) {
          l.blocked = true;
          out.oversizedBlocks++;
          anomalies.push({ ids: [l.id], details: { reason: 'oversized_block', candidates: cands.length, maxBlockSize: f.maxBlockSize } });
          continue;
        }
        for (const b of cands) {
          const score = scoreCandidate(l, b, f).score;
          if (score >= f.proposeScore) pairs.push({ ledgerId: l.id, bankId: b.id, score });
        }
      }
      const { chosen, ambiguous } = assignBlock(pairs, f);
      for (const p of chosen) addMatch(p.score, 'one_to_one', [ledgerById.get(p.ledgerId)!], [bankById.get(p.bankId)!]);
      for (const group of ambiguous) {
        for (const p of group) ledgerById.get(p.ledgerId)!.blocked = bankById.get(p.bankId)!.blocked = true;
        anomalies.push({
          ids: sortIds(group.flatMap((p) => [p.ledgerId, p.bankId])),
          details: { reason: 'ambiguous_pair', candidates: group },
        });
        out.ambiguous++;
      }

      // Exact-sum groups on the leftovers: a ledger <- N banks, then a bank <- N ledgers of the block.
      const group = (target: Row, pool: Row[], kind: 'one_to_many' | 'many_to_one'): void => {
        if (pool.length < 2) return;
        const { solutions } = searchGroups(target, pool, f.maxGroupSize);
        if (solutions.length === 1) {
          const [ls, bs] = kind === 'one_to_many' ? [[target], solutions[0]!] : [solutions[0]!, [target]];
          addMatch(GROUP_SCORE, kind, ls, bs);
        } else if (solutions.length > 1) {
          target.blocked = true;
          anomalies.push({
            ids: sortIds([target.id, ...solutions.flat().map((r) => r.id)]),
            details: { reason: 'ambiguous_group', target: target.id, groups: solutions.map((s) => s.map((r) => r.id)) },
          });
          out.ambiguous++;
        }
      };
      // Only banks sharing a key with a ledger of the block can be in a group (index kept small).
      const ledgerIdx = keyIndex(ledgers.filter((l) => !l.used && !l.blocked));
      const bankIdx = keyIndex(banks.filter((b) => !b.used && !b.blocked && keysOf(b).some((k) => ledgerIdx.has(k))));
      for (const l of ledgers) if (!l.used && !l.blocked) group(l, keyPool(bankIdx, l, w), 'one_to_many');
      const targets = sortRows(new Set([...bankIdx.values()].flat()));
      for (const b of targets) if (!b.used && !b.blocked) group(b, keyPool(ledgerIdx, b, w), 'many_to_one');

      if (matches.length > 0) {
        const items = matches.flatMap((m, i) => [
          ...m.ledgers.map((r) => [i + 1, r.id, 'ledger'] as const),
          ...m.banks.map((r) => [i + 1, r.id, 'bank'] as const),
        ]);
        await c.query(INSERT_MATCHES_SQL, [
          job.campaignId,
          job.runId,
          job.id,
          matches.map((m) => m.score),
          matches.map((m) => m.status),
          matches.map((m) => m.kind),
          items.map((x) => x[0]),
          items.map((x) => x[1]),
          items.map((x) => x[2]),
        ]);
      }
      if (anomalies.length > 0) {
        await c.query(INSERT_ANOMALIES_SQL, [job.campaignId, job.runId, job.id, anomalies.map((a) => JSON.stringify(a))]);
      }
    };

    let buf: Row[] = [];
    let done = false;
    while (!done || buf.length > 0) {
      if (!done) {
        const r = await c.query(`FETCH ${PAGE} FROM pass3_ledger`);
        for (const row of r.rows as DbRow[]) buf.push(toRow(row, 'ledger'));
        done = r.rows.length < PAGE;
      }
      // Keep the last (currency, day) back until it is complete: a day never spans two blocks.
      let cut = buf.length;
      if (!done) {
        const last = buf[buf.length - 1]!;
        while (cut > 0 && buf[cut - 1]!.currency === last.currency && buf[cut - 1]!.day === last.day) cut--;
      }
      if (cut === 0) continue;
      const ready = buf.slice(0, cut);
      buf = buf.slice(cut);
      for (let i = 0; i < ready.length; ) {
        let j = i;
        while (j < ready.length && ready[j]!.currency === ready[i]!.currency) j++;
        await processBlock(ready.slice(i, j));
        i = j;
      }
    }
    await c.query('CLOSE pass3_ledger');
  });
  logger.info({ jobId: job.id, month, ...out, ms: Math.round(performance.now() - t0) }, 'pass3 done');
  return out;
}
