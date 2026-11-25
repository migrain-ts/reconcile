import { parseRuleSet, scoreCandidate, similarity, type NormalizedTx, type RuleSet, type Side } from '@reconcile/core';
import type { Job } from '@reconcile/db';
import type { PoolClient } from 'pg';
import type { JobContext } from '../runtime.js';
import { assignBlock, cmpId, GROUP_POOL_MAX, searchGroups } from './assign.js';
import { inJobTransaction, notResolvedAnomaly, REJECTED_PAIRS_SQL } from './sql.js';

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

/** R26: an `ambiguous` anomaly already resolved with the same transaction_ids is not re-created. */
const INSERT_ANOMALIES_SQL = `
INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
SELECT $1, $2, $3, 'ambiguous', i.ids, u.a->'details'
FROM unnest($4::jsonb[]) WITH ORDINALITY AS u(a, ord)
CROSS JOIN LATERAL (SELECT ARRAY(SELECT jsonb_array_elements_text(u.a->'ids')::bigint) AS ids) i
WHERE ${notResolvedAnomaly(`'ambiguous'`, 'i.ids')}
ORDER BY u.ord`;

/** Ledger rows fetched per cursor round trip (transport only: steps are data-defined days). */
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
  /** Group search overflowed once: never group-searched again (no repeated anomaly). */
  noGroup?: boolean;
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

/**
 * Upper bound of scoreCandidate(l, b, f).score from its cheap components only (amount, date,
 * reference computed exactly as scoreCandidate does; counterparty and label similarities, the costly
 * trigram/token Dice, taken as 1). Same currency assumed (the callers' candidates are). Pass 3 skips
 * a pair whose bound is below proposeScore (minus a float slack): such a pair could never reach
 * proposeScore, so skipping it leaves every result identical (Task 22b: candidates per ledger grow
 * with the density of rows per day, this keeps the costly scoring to the few that can pass).
 */
export function scoreUpperBound(
  l: NormalizedTx & { day: number },
  b: NormalizedTx & { day: number },
  f: Fuzzy,
  /** The exact counterparty similarity when already computed (second stage), else its maximum 1. */
  counterparty = 1,
): number {
  const w = f.weights;
  const delta = l.amountMinor - b.amountMinor;
  const amount = Math.max(0, 1 - Number(delta < 0n ? -delta : delta) / f.amountScaleMinor);
  const dd = Math.abs(l.day - b.day);
  const date = f.dateWindowDays === 0 ? (dd === 0 ? 1 : 0) : Math.max(0, 1 - dd / f.dateWindowDays);
  const reference = l.referenceNorm !== '' && l.referenceNorm === b.referenceNorm ? 1 : 0;
  const total = w.amount + w.date + w.reference + w.counterparty + w.label;
  return (w.amount * amount + w.date * date + w.reference * reference + w.counterparty * counterparty + w.label) / total;
}

/** Float slack of the pre-filter: a pair is skipped only when its bound is clearly below proposeScore. */
const BOUND_EPS = 1e-9;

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

const byAmountThenId = (a: Row, b: Row): number =>
  a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : cmpId(a.id, b.id);

export interface Pass3Result {
  auto: number;
  proposed: number;
  ambiguous: number;
  oversizedBlocks: number;
  oversizedGroups: number;
  /** Transactions placed in the new auto/proposed matches. */
  rows: number;
}

/**
 * Job `pass3`, params `{ month }`. One job transaction (inJobTransaction: planner guard, per-job
 * advisory lock): delete this job's previous auto/proposed matches (validated/rejected ones are
 * kept) and its open anomalies (R27: resolved ones survive a replay), then stream the month's ledger residue by cursor.
 *
 * Blocks are data-defined, never by the fetch size (`opts.page`, test hook): one step = the core
 * ledgers of one (currency, day) d, in cursor order. Competitors = the other unmatched, unblocked
 * ledgers of the same currency within [d - 2w, d + 2w] (two ledgers in range of one bank are at most
 * 2w apart): a lookbehind/lookahead buffer, the cursor being read ahead until day d + 2w is complete.
 * Banks of the step = sliding window [d - w, d + w] (each bank day read once; rows matched by this
 * job dropped in memory).
 * Per step: 1:1 core candidates (same currency, |days| <= w, |amount delta| <= amountBound), more
 * than maxBlockSize for a ledger -> oversized (anomaly, no match). Competitor pairs = competitors x
 * banks that are candidates (>= proposeScore) of a core ledger. assignBlock runs on core + competitor
 * pairs; only core ledgers are matched (a competitor's pair may take its bank first and is decided
 * on its own day). An ambiguous group with a core ledger -> anomaly, all its rows blocked; one
 * without core ledger is left to its own day. Then exact-sum groups: core ledgers as 1:N targets,
 * then banks sharing a key with a core ledger as N:1 targets (pool = buffered ledgers of the month
 * within w of the bank, any day). An eligible pool > GROUP_POOL_MAX -> 'oversized_group' anomaly,
 * target never group-searched again.
 * R25: a rejected (ledger, bank) pair (REJECTED_PAIRS_SQL) is never scored as a 1:1 candidate (core
 * or competitor) and never part of a group. R26: a resolved anomaly is not re-created.
 * Memory: the ledger buffer (4w + 1 days of one currency; evicted by day only, matched/blocked rows
 * stay in it and are skipped) and the bank window (2w + 1 days); never the whole month.
 */
export async function runPass3(
  { pool, logger }: JobContext,
  job: Job,
  opts: { page?: number } = {},
): Promise<Pass3Result> {
  const page = opts.page ?? PAGE;
  const month = monthOf(job);
  const run = await pool.query('SELECT rule_snapshot FROM campaign_runs WHERE id = $1 AND campaign_id = $2', [
    job.runId,
    job.campaignId,
  ]);
  if (!run.rows[0]) throw new Error(`run ${job.runId} of campaign ${job.campaignId} not found`);
  const f = parseRuleSet(run.rows[0].rule_snapshot).passes.fuzzy;
  const w = f.dateWindowDays;
  const bound = amountBound(f);
  const out: Pass3Result = { auto: 0, proposed: 0, ambiguous: 0, oversizedBlocks: 0, oversizedGroups: 0, rows: 0 };
  const t0 = performance.now();

  await inJobTransaction(pool, job.id, async (c: PoolClient) => {
    await c.query(`DELETE FROM matches WHERE job_id = $1 AND status IN ('auto', 'proposed')`, [job.id]);
    await c.query(`DELETE FROM anomalies WHERE job_id = $1 AND status = 'open'`, [job.id]); // R27
    await c.query(`DECLARE pass3_ledger NO SCROLL CURSOR FOR ${LEDGER_CURSOR_SQL}`, [job.campaignId, month]);
    // R25: pairs a human rejected are never scored nor grouped (tiny set, read once per job).
    const rj = await c.query(REJECTED_PAIRS_SQL, [job.campaignId]);
    const rejectedPairs = new Set(rj.rows.map((r) => `${r.ledger_id}:${r.bank_id}`));
    const rejected = (ledgerId: string, bankId: string): boolean =>
      rejectedPairs.size > 0 && rejectedPairs.has(`${ledgerId}:${bankId}`);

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
      // In place (no new large array per step: they pile up in large-object space until a major GC).
      let k = 0;
      while (k < win.length && win[k]!.day < lo) k++;
      if (k > 0) win.splice(0, k);
      let used = 0;
      for (const b of win) if (b.used) used++;
      if (used * 4 > win.length) win = win.filter((b) => !b.used); // occasional compaction
    };

    /** One day: `core` ledgers, `eachCompetitor` visits the other unmatched ledgers within 2w. */
    const step = async (dayRows: Row[], eachCompetitor: (fn: (l: Row) => void) => void): Promise<void> => {
      // Ledgers of this day already consumed by an earlier step (member of an N:1 group of an earlier
      // day, or blocked in an ambiguity) are not core: every use of `core` below sees only available rows.
      const core = dayRows.filter((l) => !l.used && !l.blocked);
      if (core.length === 0) return;
      const d = core[0]!.day;
      await slide(core[0]!.currency, d - w, d + w);
      const banks = win.filter((b) => !b.used && !b.blocked);
      const byAmount = bound === null ? banks : banks.sort(byAmountThenId);
      const ledgerById = new Map(core.map((l) => [l.id, l]));
      const bankById = new Map<string, Row>();
      const isCore = new Set(core.map((l) => l.id));
      const matches: NewMatch[] = [];
      const anomalies: { ids: string[]; details: object }[] = [];
      const addMatch = (score: number, kind: NewMatch['kind'], ls: Row[], bs: Row[]): void => {
        const status = statusOf(score, f);
        if (!status) return;
        for (const r of [...ls, ...bs]) r.used = true;
        matches.push({ score, status, kind, ledgers: ls, banks: bs });
        out[status]++;
        out.rows += ls.length + bs.length;
      };
      /** Score of (l, b), or null when it cannot reach proposeScore (bound first: see scoreUpperBound). */
      const scoreOf = (l: Row, b: Row): number | null => {
        if (scoreUpperBound(l, b, f) < f.proposeScore - BOUND_EPS) return null;
        // Second stage: the (shorter) counterparty similarity first, the label one only if it can still pass.
        const cp = similarity(l.counterpartyNorm, b.counterpartyNorm);
        if (scoreUpperBound(l, b, f, cp) < f.proposeScore - BOUND_EPS) return null;
        const score = scoreCandidate(l, b, f).score;
        return score < f.proposeScore ? null : score;
      };
      const candidates = (l: Row, rows: Row[]): Row[] =>
        (bound === null ? rows : amountRange(rows, l.amountMinor - bound, l.amountMinor + bound)).filter(
          (r) => Math.abs(r.day - l.day) <= w,
        );

      // 1:1: core pairs, then competitor pairs on the banks the core cares about.
      const pairs = [];
      const coreBanks = new Set<Row>();
      for (const l of core) {
        const cands = candidates(l, byAmount);
        if (cands.length > f.maxBlockSize) {
          l.blocked = true;
          out.oversizedBlocks++;
          anomalies.push({ ids: [l.id], details: { reason: 'oversized_block', candidates: cands.length, maxBlockSize: f.maxBlockSize } });
          continue;
        }
        for (const b of cands) {
          if (rejected(l.id, b.id)) continue;
          const score = scoreOf(l, b);
          if (score === null) continue;
          pairs.push({ ledgerId: l.id, bankId: b.id, score });
          coreBanks.add(b);
          bankById.set(b.id, b);
        }
      }
      if (coreBanks.size > 0) {
        const targets = [...coreBanks].sort(byAmountThenId); // small: the core's candidate banks
        eachCompetitor((l) => {
          for (const b of candidates(l, targets)) {
            if (rejected(l.id, b.id)) continue;
            const score = scoreOf(l, b);
            if (score === null) continue;
            pairs.push({ ledgerId: l.id, bankId: b.id, score });
            ledgerById.set(l.id, l);
          }
        });
      }
      const { chosen, ambiguous } = assignBlock(pairs, f);
      for (const p of chosen) {
        if (isCore.has(p.ledgerId)) addMatch(p.score, 'one_to_one', [ledgerById.get(p.ledgerId)!], [bankById.get(p.bankId)!]);
      }
      for (const group of ambiguous) {
        if (!group.some((p) => isCore.has(p.ledgerId))) continue; // decided on the competitors' own day
        for (const p of group) ledgerById.get(p.ledgerId)!.blocked = bankById.get(p.bankId)!.blocked = true;
        anomalies.push({
          ids: sortIds(group.flatMap((p) => [p.ledgerId, p.bankId])),
          details: { reason: 'ambiguous_pair', candidates: group },
        });
        out.ambiguous++;
      }

      // Exact-sum groups on the leftovers: a core ledger <- N banks, then a bank <- N core ledgers.
      const group = (target: Row, candidates: Row[], kind: 'one_to_many' | 'many_to_one'): void => {
        // R25: a group's ledger-bank pairs are exactly (target, member) pairs (one side is the target
        // alone), so dropping members rejected with the target excludes exactly the groups holding one.
        const pool = candidates.filter((r) => !(kind === 'one_to_many' ? rejected(target.id, r.id) : rejected(r.id, target.id)));
        if (pool.length < 2 || target.noGroup) return;
        const { solutions, overflow } = searchGroups(target, pool, f.maxGroupSize);
        if (overflow) {
          target.noGroup = true;
          anomalies.push({ ids: [target.id], details: { reason: 'oversized_group', target: target.id, maxPool: GROUP_POOL_MAX } });
          out.oversizedGroups++;
        } else if (solutions.length === 1) {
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
      // Targets: banks sharing a key with a core ledger (index kept small). A group is thus searched
      // at the latest on the day of its earliest member.
      const ledgerIdx = keyIndex(core.filter((l) => !l.used && !l.blocked));
      const bankIdx = keyIndex(banks.filter((b) => !b.used && !b.blocked && keysOf(b).some((k) => ledgerIdx.has(k))));
      for (const l of core) if (!l.used && !l.blocked) group(l, keyPool(bankIdx, l, w), 'one_to_many');
      // N:1 pool: every buffered ledger (core + lookbehind/lookahead, all of this month by the cursor)
      // with a target key. A bank is within w of d, so its members (within w of it) lie in
      // [d - 2w, d + 2w], fully buffered: the pool does not depend on the fetch size. Members of later
      // days are marked used, so their own step skips them.
      eachCompetitor((l) => {
        for (const k of keysOf(l)) if (bankIdx.has(k)) (ledgerIdx.get(k) ?? ledgerIdx.set(k, []).get(k)!).push(l);
      });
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

    // buf: ledgers in cursor order (currency, day, id); [0, next) = lookbehind (days >= d - 2w),
    // [next, ...) = not yet processed (lookahead read up to d + 2w).
    const buf: Row[] = [];
    let next = 0;
    let done = false;
    const fetchMore = async (): Promise<void> => {
      const r = await c.query(`FETCH ${page} FROM pass3_ledger`);
      for (const row of r.rows as DbRow[]) buf.push(toRow(row, 'ledger'));
      done = r.rows.length < page;
    };
    for (;;) {
      if (next >= buf.length) {
        if (done) break;
        await fetchMore();
        continue;
      }
      const { currency: cur, day: d } = buf[next]!;
      const last = buf[buf.length - 1]!;
      if (!done && last.currency === cur && last.day <= d + 2 * w) {
        await fetchMore(); // lookahead: all ledgers up to d + 2w must be buffered
        continue;
      }
      let end = next;
      while (end < buf.length && buf[end]!.currency === cur && buf[end]!.day === d) end++;
      const [from, to] = [next, end];
      await step(buf.slice(from, to), (fn) => {
        for (let i = 0; i < buf.length; i++) {
          const r = buf[i]!;
          if (r.currency !== cur) {
            if (i >= to) break;
            continue;
          }
          if (r.day > d + 2 * w) break;
          if ((i < from || i >= to) && r.day >= d - 2 * w && !r.used && !r.blocked) fn(r);
        }
      });
      // Drop what no later day can see (other currency, or older than next day - 2w), in place.
      let start = 0;
      while (start < end && (buf[start]!.currency !== cur || buf[start]!.day < d + 1 - 2 * w)) start++;
      buf.splice(0, start);
      next = end - start;
    }
    await c.query('CLOSE pass3_ledger');
  });
  logger.info({ month, ...out, ms: Math.round(performance.now() - t0) }, 'pass3 done');
  return out;
}
