import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { defaultRuleSet } from '@reconcile/core';
import { createCampaign, monthParity, startRun, type Job } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { defaultMix, generateDataset } from '@reconcile/bench';
import { importFile, presets, registerImport } from '@reconcile/ingest';
import { handlers } from '../handlers/index.js';
import { runWorker, type Handler } from '../runtime.js';
import { runFinalize } from './finalize.js';

const ctx = (pool: Pool) => ({ pool, workerId: 'w', logger: { info() {}, warn() {}, error() {} } });

async function setupRun(pool: Pool): Promise<{ campaignId: string; runId: string }> {
  const c = await pool.query(`INSERT INTO campaigns (name, status) VALUES ('c', 'running') RETURNING id`);
  const r = await pool.query(
    `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot, started_at)
     VALUES ($1, 'running', $2, now()) RETURNING id`,
    [c.rows[0].id, JSON.stringify(defaultRuleSet)],
  );
  return { campaignId: c.rows[0].id, runId: r.rows[0].id };
}

const finalizeJob = (runId: string, campaignId: string, id = '9000'): Job => ({
  id,
  runId,
  campaignId,
  kind: 'finalize',
  phase: 6,
  params: {},
  attempts: 1,
});

interface TxIn {
  side: 'ledger' | 'bank';
  amount?: number;
  currency?: string;
  date?: string;
  ref?: string;
  dedup?: string;
}

async function tx(pool: Pool, campaignId: string, t: TxIn): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, dedup_key, bucket)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0) RETURNING id`,
    [campaignId, t.side, t.amount ?? 10_000, t.currency ?? 'EUR', t.date ?? '2025-02-10', t.ref ?? '', t.dedup ?? null],
  );
  return rows[0].id;
}

async function match(
  pool: Pool,
  campaignId: string,
  runId: string,
  status: string,
  pass: number,
  ledgers: string[],
  banks: string[],
  active = true,
): Promise<void> {
  const m = await pool.query(
    `INSERT INTO matches (campaign_id, run_id, job_id, pass, score, status, kind)
     VALUES ($1, $2, 1, $3, 0.9, $4, 'one_to_one') RETURNING id`,
    [campaignId, runId, pass, status],
  );
  for (const [side, ids] of [
    ['ledger', ledgers],
    ['bank', banks],
  ] as const) {
    for (const id of ids) {
      await pool.query(
        `INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active) VALUES ($1, $2, $3, $4, $5)`,
        [m.rows[0].id, id, campaignId, side, active],
      );
    }
  }
}

async function counts(pool: Pool, runId: string): Promise<Record<string, number>> {
  const { rows } = await pool.query(
    `SELECT type, count(*)::int AS n FROM anomalies WHERE run_id = $1 GROUP BY type ORDER BY type`,
    [runId],
  );
  return Object.fromEntries(rows.map((r) => [r.type, r.n]));
}

async function stats(pool: Pool, runId: string) {
  const { rows } = await pool.query(
    `SELECT imported::int, matched::int, unmatched::int, anomalies::int, match_rate, duration_ms FROM run_stats WHERE run_id = $1`,
    [runId],
  );
  return rows[0];
}

/** Anomalies without their ids / timestamps, sorted: replay comparison. */
async function snapshot(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT id, type, job_id, run_id, status, transaction_ids, details FROM anomalies ORDER BY type, transaction_ids`,
  );
  return rows;
}

describe('runFinalize', () => {
  it('minimal dataset: exact count of each anomaly type, run_stats, pass-3 ambiguous anomalies untouched', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const L = (t: Omit<TxIn, 'side'> = {}) => tx(pool, campaignId, { side: 'ledger', ...t });
      const B = (t: Omit<TxIn, 'side'> = {}) => tx(pool, campaignId, { side: 'bank', ...t });

      // amount_diff: accepted pass-2 match, amounts differ by 50.
      await match(pool, campaignId, runId, 'auto', 2, [await L({ ref: 'A1' })], [await B({ ref: 'A1', amount: 10_050 })]);
      // date_gap: validated match, 2 days apart.
      await match(pool, campaignId, runId, 'validated', 2, [await L({ ref: 'D1' })], [await B({ ref: 'D1', date: '2025-02-12' })]);
      // exact pass-1 match: no anomaly.
      await match(pool, campaignId, runId, 'auto', 1, [await L({ ref: 'E1' })], [await B({ ref: 'E1' })]);
      // proposed match: awaiting review, never an orphan, never amount_diff (not accepted).
      await match(pool, campaignId, runId, 'proposed', 3, [await L()], [await B({ amount: 10_400 })]);
      // rejected match with inactive items: both rows are orphans.
      await match(pool, campaignId, runId, 'rejected', 3, [await L()], [await B()], false);
      // plain orphans
      await L({ ref: 'O1' });
      await B({ ref: 'O2' });
      // duplicates (R23), one anomaly per copy, copies are never orphans:
      // - ledger K1: original matched, copy unmatched (same content AND dedup_key) -> 1 copy ('content');
      // - bank dupB: 3 rows, empty reference, different amounts, same dedup_key -> 2 copies ('dedup_key'),
      //   the unmatched original stays an orphan;
      // - bank DC: 2 rows with the same content (non-empty reference), no dedup_key -> 1 copy;
      // - 2 identical ledgers with an EMPTY reference and no dedup_key -> not grouped, 2 orphans;
      // - the same dedup_key on both sides is not a duplicate.
      const k1 = await L({ ref: 'K1', dedup: 'dupA' });
      await match(pool, campaignId, runId, 'auto', 1, [k1], [await B({ ref: 'K1' })]);
      const k1copy = await L({ ref: 'K1', dedup: 'dupA' });
      const dupB = [];
      for (let i = 0; i < 3; i++) dupB.push(await B({ amount: 20_000 + i, dedup: 'dupB' }));
      const dc = [await B({ ref: 'DC', amount: 15_000 }), await B({ ref: 'DC', amount: 15_000 })];
      await L({ amount: 40_000 });
      await L({ amount: 40_000 });
      await L({ amount: 30_000, dedup: 'cross' });
      await B({ amount: 30_000, dedup: 'cross' });
      // currency_diff: unique pair (same reference + amount, 1 day apart, EUR vs USD).
      await L({ ref: 'C1', amount: 5000, currency: 'EUR' });
      await B({ ref: 'C1', amount: 5000, currency: 'USD', date: '2025-02-11' });
      // not currency_diff: two bank candidates (ignored), outside the 3-day window, empty reference.
      await L({ ref: 'C2', amount: 7000 });
      await B({ ref: 'C2', amount: 7000, currency: 'USD' });
      await B({ ref: 'C2', amount: 7000, currency: 'GBP' });
      await L({ ref: 'C3', amount: 8000, date: '2025-02-01' });
      await B({ ref: 'C3', amount: 8000, currency: 'USD', date: '2025-02-20' });
      await L({ amount: 9000 });
      await B({ amount: 9000, currency: 'USD' });
      // pass-3 ambiguous anomaly of this run (job 4000): finalize must not touch it.
      await pool.query(
        `INSERT INTO anomalies (campaign_id, run_id, job_id, type, transaction_ids, details)
         VALUES ($1, $2, 4000, 'ambiguous', '{1,2}', '{"reason":"ambiguous_pair"}')`,
        [campaignId, runId],
      );
      const ambiguousBefore = (await pool.query(`SELECT * FROM anomalies WHERE type = 'ambiguous'`)).rows;

      await runFinalize(ctx(pool), finalizeJob(runId, campaignId));

      // ledger 15 rows: 4 matched (A1, D1, E1, K1), 1 proposed, 1 copy (K1), 9 orphans.
      // bank 18 rows: 4 matched, 1 proposed, 3 copies (dupB x2, DC), 10 orphans.
      expect(await counts(pool, runId)).toEqual({
        orphan_ledger: 9,
        orphan_bank: 10,
        duplicate: 4,
        amount_diff: 1,
        date_gap: 1,
        currency_diff: 1,
        ambiguous: 1,
      });
      expect((await pool.query(`SELECT * FROM anomalies WHERE type = 'ambiguous'`)).rows).toEqual(ambiguousBefore);
      const s = await stats(pool, runId);
      expect(s).toMatchObject({ imported: 33, matched: 8, unmatched: 25, anomalies: 27 });
      expect(s.match_rate).toBeCloseTo(8 / 33, 6);
      expect(Number(s.duration_ms)).toBeGreaterThanOrEqual(0);

      const details = async (type: string) =>
        (await pool.query(`SELECT details, cardinality(transaction_ids) AS n FROM anomalies WHERE type = $1 ORDER BY id`, [type])).rows;
      expect((await details('amount_diff'))[0]).toMatchObject({ n: 2, details: { amount_delta_minor: 50, date_gap_days: 0 } });
      expect((await details('date_gap'))[0]).toMatchObject({ n: 2, details: { amount_delta_minor: 0, date_gap_days: 2 } });
      expect((await details('currency_diff'))[0]).toMatchObject({
        n: 2,
        details: { ledger_currency: 'EUR', bank_currency: 'USD', amount_minor: 5000 },
      });
      const dups = await pool.query(`SELECT transaction_ids, details FROM anomalies WHERE type = 'duplicate' ORDER BY transaction_ids`);
      expect(dups.rows).toEqual([
        { transaction_ids: [k1copy], details: { of: Number(k1), key: 'content', groupSize: 2 } },
        { transaction_ids: [dupB[1]], details: { of: Number(dupB[0]), key: 'dedup_key', groupSize: 3 } },
        { transaction_ids: [dupB[2]], details: { of: Number(dupB[0]), key: 'dedup_key', groupSize: 3 } },
        { transaction_ids: [dc[1]], details: { of: Number(dc[0]), key: 'content', groupSize: 2 } },
      ]);
      // copies are never orphans; unmatched originals are
      const orphanIds = (await pool.query(`SELECT transaction_ids[1] AS id FROM anomalies WHERE type LIKE 'orphan%'`)).rows.map((r) => r.id);
      for (const copy of [k1copy, dupB[1], dupB[2], dc[1]]) expect(orphanIds).not.toContain(copy);
      for (const orig of [dupB[0], dc[0]]) expect(orphanIds).toContain(orig);
      // every anomaly row of finalize carries the job and run ids
      const own = await pool.query(`SELECT DISTINCT job_id, run_id FROM anomalies WHERE type <> 'ambiguous'`);
      expect(own.rows).toEqual([{ job_id: '9000', run_id: runId }]);
    }));

  it('a group of 60 identical rows: 59 duplicate anomalies (one per copy, one id each), 1 orphan', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ids: string[] = [];
      for (let i = 0; i < 60; i++) ids.push(await tx(pool, campaignId, { side: 'bank', ref: 'BIG', dedup: 'big' }));
      await runFinalize(ctx(pool), finalizeJob(runId, campaignId));
      const { rows } = await pool.query(`SELECT transaction_ids, details FROM anomalies WHERE type = 'duplicate' ORDER BY id`);
      expect(rows.map((r) => r.transaction_ids)).toEqual(ids.slice(1).map((x) => [x]));
      for (const r of rows) expect(r.details).toEqual({ of: Number(ids[0]), key: 'content', groupSize: 60 });
      expect(await counts(pool, runId)).toEqual({ duplicate: 59, orphan_bank: 1 });
    }));

  it('replay: same anomalies, no duplicates, pass-3 ambiguous ones untouched, run_stats upserted', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', dedup: 'k' });
      await tx(pool, campaignId, { side: 'ledger', dedup: 'k' });
      await tx(pool, campaignId, { side: 'bank', ref: 'X' });
      await pool.query(
        `INSERT INTO anomalies (campaign_id, run_id, job_id, type) VALUES ($1, $2, 4000, 'ambiguous')`,
        [campaignId, runId],
      );
      await runFinalize(ctx(pool), finalizeJob(runId, campaignId));
      const first = await snapshot(pool);
      await runFinalize(ctx(pool), finalizeJob(runId, campaignId));
      await handlers.finalize!(ctx(pool), finalizeJob(runId, campaignId));
      const strip = (rows: Awaited<ReturnType<typeof snapshot>>) =>
        rows.map(({ id, ...r }) => (r.type === 'ambiguous' ? { id, ...r } : r));
      expect(strip(await snapshot(pool))).toEqual(strip(first));
      expect(await counts(pool, runId)).toEqual({ orphan_ledger: 1, orphan_bank: 1, duplicate: 1, ambiguous: 1 });
      expect((await pool.query('SELECT count(*)::int AS n FROM run_stats')).rows[0].n).toBe(1);
    }));

  it('empty campaign and single-side campaign: matchRate 0 (never NaN), no exception', () =>
    withTestDb(async (pool) => {
      const empty = await setupRun(pool);
      await runFinalize(ctx(pool), finalizeJob(empty.runId, empty.campaignId, '9001'));
      expect(await stats(pool, empty.runId)).toMatchObject({ imported: 0, matched: 0, unmatched: 0, anomalies: 0, match_rate: 0 });

      const single = await setupRun(pool);
      for (let i = 0; i < 3; i++) await tx(pool, single.campaignId, { side: 'ledger', ref: `S${i}` });
      await runFinalize(ctx(pool), finalizeJob(single.runId, single.campaignId, '9002'));
      expect(await stats(pool, single.runId)).toMatchObject({ imported: 3, matched: 0, unmatched: 3, anomalies: 3, match_rate: 0 });
      expect(await counts(pool, single.runId)).toEqual({ orphan_ledger: 3 });
    }));

  it('rejects an unknown run', () =>
    withTestDb(async (pool) => {
      const { campaignId } = await setupRun(pool);
      await expect(runFinalize(ctx(pool), finalizeJob('999999', campaignId))).rejects.toThrow(/run/);
    }));
});

describe('finalize through the worker runtime', () => {
  /** createCampaign + rows + startRun (real plan: 64 pass1, pass2/pass3 per month, finalize). */
  async function plannedRun(pool: Pool): Promise<{ campaignId: string; runId: string }> {
    const { id } = await createCampaign(pool, { name: 'rt' });
    await tx(pool, id, { side: 'ledger', ref: 'P1' });
    await tx(pool, id, { side: 'bank', ref: 'P1' });
    await tx(pool, id, { side: 'bank', ref: 'P2', date: '2025-03-05' });
    await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [id]);
    const { runId } = await startRun(pool, id);
    return { campaignId: id, runId };
  }

  async function drive(pool: Pool, hs: typeof handlers, runId: string): Promise<string> {
    const ac = new AbortController();
    const p = runWorker({ pool, handlers: hs, concurrency: 2, leaseSeconds: 30, maxAttempts: 1, pollMs: 10, signal: ac.signal, logger: ctx(pool).logger });
    let status = 'running';
    for (let i = 0; i < 3000 && status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      status = (await pool.query('SELECT status FROM campaign_runs WHERE id = $1', [runId])).rows[0].status;
    }
    ac.abort();
    await p;
    return status;
  }

  it('all jobs done: run and campaign completed, run_stats written, finished_at set', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await plannedRun(pool);
      expect(await drive(pool, handlers, runId)).toBe('completed');
      expect((await pool.query('SELECT status FROM campaigns WHERE id = $1', [campaignId])).rows[0].status).toBe('completed');
      expect((await pool.query('SELECT finished_at FROM campaign_runs WHERE id = $1', [runId])).rows[0].finished_at).not.toBeNull();
      expect(await stats(pool, runId)).toMatchObject({ imported: 3, matched: 2, unmatched: 1, anomalies: 1 });
    }), 60_000);

  it('a failed job in the run: finalize still runs, run and campaign partial', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await plannedRun(pool);
      const boom: Handler = async () => {
        throw new Error('boom');
      };
      expect(await drive(pool, { ...handlers, pass2: boom }, runId)).toBe('partial');
      expect((await pool.query('SELECT status FROM campaigns WHERE id = $1', [campaignId])).rows[0].status).toBe('partial');
      const jobs = await pool.query(`SELECT kind, status FROM jobs WHERE run_id = $1 AND kind IN ('pass2', 'finalize') ORDER BY id`, [runId]);
      expect(jobs.rows).toEqual([
        { kind: 'pass2', status: 'failed' },
        { kind: 'pass2', status: 'failed' },
        { kind: 'finalize', status: 'done' },
      ]);
      expect(await stats(pool, runId)).toMatchObject({ imported: 3, matched: 2 });
    }), 60_000);
});

/** Every distinct month of the campaign, in planner phase order (even parity first). */
async function monthsByPhase(pool: Pool, campaignId: string): Promise<string[][]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT to_char(date_trunc('month', booked_on), 'YYYY-MM-DD') AS m FROM transactions WHERE campaign_id = $1 ORDER BY 1`,
    [campaignId],
  );
  const months = rows.map((r) => r.m as string);
  return [0, 1].map((p) => months.filter((m) => monthParity(m) === p));
}

describe('finalize on the bench generator', () => {
  it('20k dataset after passes 1-3: orphan / duplicate anomalies vs truth.csv', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'finalize-truth-'));
      try {
        const gen = await generateDataset({ seed: 7, total: 20_000, mix: defaultMix }, dir);
        const { campaignId, runId } = await setupRun(pool);
        const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ('fr', $1) RETURNING id`, [
          JSON.stringify(presets.csvFr),
        ]);
        for (const [side, filePath] of [
          ['ledger', gen.ledgerPath],
          ['bank', gen.bankPath],
        ] as const) {
          const { importId } = await registerImport(pool, { campaignId, side, filePath, sourceProfileId: sp.rows[0].id });
          await importFile(pool, { importId, filePath, profile: presets.csvFr, batchSize: 5000 });
        }
        let id = 5000;
        const job = (kind: Job['kind'], phase: number, params: unknown): Job =>
          ({ id: String(id++), runId, campaignId, kind, phase, params, attempts: 1 });
        for (let b = 0; b < 64; b++) await handlers.pass1!(ctx(pool), job('pass1', 1, { bucket: b }));
        const phases = await monthsByPhase(pool, campaignId);
        for (const [kind, first] of [
          ['pass2', 2],
          ['pass3', 4],
        ] as const) {
          for (const months of phases) {
            await Promise.all(months.map((m) => handlers[kind]!(ctx(pool), job(kind, first + monthParity(m), { month: m }))));
          }
        }
        await handlers.finalize!(ctx(pool), job('finalize', 6, {}));

        const truth = (await readFile(gen.truthPath, 'utf8')).trim().split('\n').slice(1).map((l) => l.split(','));
        const catOf = new Map<string, string>();
        for (const [l, b, cat] of truth) for (const x of [...l!.split('|'), ...b!.split('|')]) if (x) catOf.set(x, cat!);
        const flagged = async (type: string): Promise<string[]> =>
          (
            await pool.query(
              `SELECT t.external_id FROM anomalies a JOIN transactions t ON t.id = ANY (a.transaction_ids)
               WHERE a.run_id = $1 AND a.type = $2`,
              [runId, type],
            )
          ).rows.map((r) => r.external_id);
        const report: Record<string, object> = {};
        const score = (type: string, cat: string, flaggedIds: string[]) => {
          const truthIds = [...catOf].filter(([, c]) => c === cat).map(([x]) => x);
          const hit = flaggedIds.filter((x) => catOf.get(x) === cat).length;
          const fpByCat: Record<string, number> = {};
          for (const x of flaggedIds) if (catOf.get(x) !== cat) fpByCat[catOf.get(x)!] = (fpByCat[catOf.get(x)!] ?? 0) + 1;
          report[type] = {
            flagged: flaggedIds.length,
            truth: truthIds.length,
            precision: flaggedIds.length ? +(hit / flaggedIds.length).toFixed(4) : null,
            recall: truthIds.length ? +(hit / truthIds.length).toFixed(4) : null,
            falsePositivesByTruthCategory: fpByCat,
          };
          return { hit, truth: truthIds.length, fpByCat };
        };
        const ol = score('orphan_ledger', 'orphanLedger', await flagged('orphan_ledger'));
        const ob = score('orphan_bank', 'orphanBank', await flagged('orphan_bank'));
        const dup = score('duplicate', 'duplicate', await flagged('duplicate'));
        const ad = score('amount_diff', 'amountDiff', await flagged('amount_diff'));
        const dg = score('date_gap', 'dateShift', await flagged('date_gap'));
        console.log('TRUTH finalize 20k', JSON.stringify({ report, stats: await stats(pool, runId), counts: await counts(pool, runId) }));

        // Every truth orphan is reported (recall 100%).
        expect(ol.hit).toBe(ol.truth);
        expect(ob.hit).toBe(ob.truth);
        // Extra orphans are only rows the engine legitimately left unmatched: ambiguous units (never
        // matched) and fuzzyLabel pairs pass 3 did not find. Never a duplicate copy (R23: reported as
        // `duplicate`), never a row of an exact / amountDiff / dateShift / oneToMany unit.
        for (const fp of [ol.fpByCat, ob.fpByCat]) {
          expect(Object.keys(fp).every((c) => ['ambiguous', 'fuzzyLabel'].includes(c))).toBe(true);
        }
        // Generator duplicates are content copies with a new id: every one is flagged, nothing else.
        expect(dup).toEqual({ hit: dup.truth, truth: dup.truth, fpByCat: {} });
        // Pass 2 matches exactly the amountDiff / dateShift units: one anomaly each, nothing else.
        for (const s of [ad, dg]) expect(s).toEqual({ hit: s.truth, truth: s.truth, fpByCat: {} });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }), 240_000);
});
