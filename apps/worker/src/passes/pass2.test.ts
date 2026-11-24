import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { defaultRuleSet, type RuleSet } from '@reconcile/core';
import { monthParity, type Job } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { defaultMix, generateDataset } from '@reconcile/bench';
import { importFile, presets, registerImport } from '@reconcile/ingest';
import { handlers } from '../handlers/index.js';
import { runPass1 } from './pass1.js';
import { PASS2_SQL, pass2Params, runPass2 } from './pass2.js';
import { PASS_SETTINGS } from './sql.js';
import { seedSynthetic } from './synthetic.js';

const ctx = (pool: Pool) => ({ pool, workerId: 'w', logger: { info() {}, warn() {}, error() {} } });

async function setupRun(pool: Pool, rules: RuleSet = defaultRuleSet): Promise<{ campaignId: string; runId: string }> {
  const c = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  const r = await pool.query(
    `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot) VALUES ($1, 'running', $2) RETURNING id`,
    [c.rows[0].id, JSON.stringify(rules)],
  );
  return { campaignId: c.rows[0].id, runId: r.rows[0].id };
}

const job = (runId: string, campaignId: string, month: string, id = '2000'): Job => ({
  id,
  runId,
  campaignId,
  kind: 'pass2',
  phase: 2 + monthParity(month),
  params: { month },
  attempts: 1,
});
const job1 = (runId: string, campaignId: string, bucket: number): Job => ({
  id: String(1000 + bucket),
  runId,
  campaignId,
  kind: 'pass1',
  phase: 1,
  params: { bucket },
  attempts: 1,
});

interface TxIn {
  side: 'ledger' | 'bank';
  amount?: number;
  currency?: string;
  date?: string;
  ref?: string;
}

async function tx(pool: Pool, campaignId: string, t: TxIn): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, bucket)
     VALUES ($1, $2, $3, $4, $5, $6, 0) RETURNING id`,
    [campaignId, t.side, t.amount ?? 10_000, t.currency ?? 'EUR', t.date ?? '2025-02-10', t.ref ?? 'R1'],
  );
  return rows[0].id;
}

async function pairs(pool: Pool): Promise<{ l: string; b: string }[]> {
  const { rows } = await pool.query(
    `SELECT max(transaction_id) FILTER (WHERE side = 'ledger') AS l, max(transaction_id) FILTER (WHERE side = 'bank') AS b
     FROM match_items WHERE active GROUP BY match_id ORDER BY 1`,
  );
  return rows;
}

const FEB = '2025-02-01';

describe('runPass2', () => {
  it('amount diff 50 (<= 100) and 2 days -> 1 auto match, pass 2, score 0.9', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l = await tx(pool, campaignId, { side: 'ledger', amount: 10_000, date: '2025-02-10' });
      const b = await tx(pool, campaignId, { side: 'bank', amount: 10_050, date: '2025-02-12' });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 1 });
      const m = await pool.query('SELECT * FROM matches');
      expect(m.rows).toHaveLength(1);
      expect(m.rows[0]).toMatchObject({
        campaign_id: campaignId,
        run_id: runId,
        job_id: '2000',
        pass: 2,
        score: 0.9,
        status: 'auto',
        kind: 'one_to_one',
      });
      expect(await pairs(pool)).toEqual([{ l, b }]);
    }));

  it('amount diff 150, date diff 4, empty references, other currency -> no match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', ref: 'A' });
      await tx(pool, campaignId, { side: 'bank', ref: 'A', amount: 10_150 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'D' });
      await tx(pool, campaignId, { side: 'bank', ref: 'D', date: '2025-02-14' });
      await tx(pool, campaignId, { side: 'ledger', ref: '' });
      await tx(pool, campaignId, { side: 'bank', ref: '', amount: 10_001 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'C' });
      await tx(pool, campaignId, { side: 'bank', ref: 'C', currency: 'USD', amount: 10_001 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'X' });
      await tx(pool, campaignId, { side: 'bank', ref: 'Y', amount: 10_001 });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 0 });
      expect((await pool.query('SELECT count(*)::int AS n FROM matches')).rows[0].n).toBe(0);
    }));

  it('two equally good ledger candidates for one bank (or banks for one ledger) -> no match (left to pass 3)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', ref: 'A' });
      await tx(pool, campaignId, { side: 'ledger', ref: 'A' });
      await tx(pool, campaignId, { side: 'bank', ref: 'A', amount: 10_010 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'B' });
      await tx(pool, campaignId, { side: 'bank', ref: 'B', amount: 9_990, date: '2025-02-11' });
      await tx(pool, campaignId, { side: 'bank', ref: 'B', amount: 10_010, date: '2025-02-09' });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 0 });
    }));

  it('a second in-tolerance candidate on either side blocks the match, however much worse (R19)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      // Bank with 2 ledgers: diff 5 vs diff 20 -> no match.
      await tx(pool, campaignId, { side: 'ledger', ref: 'A', amount: 10_020 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'A', amount: 10_005 });
      await tx(pool, campaignId, { side: 'bank', ref: 'A', amount: 10_000 });
      // Ledger with 2 banks: diff 5 vs diff 20 -> no match.
      await tx(pool, campaignId, { side: 'ledger', ref: 'B', amount: 10_000 });
      await tx(pool, campaignId, { side: 'bank', ref: 'B', amount: 10_005 });
      await tx(pool, campaignId, { side: 'bank', ref: 'B', amount: 10_020 });
      // Same amount, dates 1 vs 3 days -> no match either.
      await tx(pool, campaignId, { side: 'ledger', ref: 'C', amount: 10_000 });
      await tx(pool, campaignId, { side: 'bank', ref: 'C', date: '2025-02-13' });
      await tx(pool, campaignId, { side: 'bank', ref: 'C', date: '2025-02-09' });
      // Control: out-of-tolerance extras (diff 150, 5 days) do not count as candidates.
      const l = await tx(pool, campaignId, { side: 'ledger', ref: 'D', amount: 10_000 });
      const b = await tx(pool, campaignId, { side: 'bank', ref: 'D', amount: 10_005 });
      await tx(pool, campaignId, { side: 'bank', ref: 'D', amount: 10_150 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'D', amount: 10_005, date: '2025-02-15' });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 1 });
      expect(await pairs(pool)).toEqual([{ l, b }]);
    }));

  it('bank 1 day into the next month matches from the previous month job, not from its own month job', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l = await tx(pool, campaignId, { side: 'ledger', date: '2025-01-31' });
      const b = await tx(pool, campaignId, { side: 'bank', date: '2025-02-01', amount: 10_030 });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB, '2001'))).toEqual({ matched: 0 });
      expect(await runPass2(ctx(pool), job(runId, campaignId, '2025-01-01', '2002'))).toEqual({ matched: 1 });
      expect(await pairs(pool)).toEqual([{ l, b }]);
    }));

  it('a competitor ledger of the adjacent month makes the bank ambiguous (margin covers competitors)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', date: '2025-01-30' });
      await tx(pool, campaignId, { side: 'ledger', date: '2025-02-01' });
      await tx(pool, campaignId, { side: 'bank', date: '2025-01-31' });
      expect(await runPass2(ctx(pool), job(runId, campaignId, '2025-01-01', '2001'))).toEqual({ matched: 0 });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB, '2002'))).toEqual({ matched: 0 });
    }));

  it('amountPct: tolerance is max(amountAbsMinor, amountPct * |ledger amount|)', () =>
    withTestDb(async (pool) => {
      const pct: RuleSet = {
        ...defaultRuleSet,
        passes: { ...defaultRuleSet.passes, tolerance: { amountAbsMinor: 100, amountPct: 0.01, dateWindowDays: 3 } },
      };
      const { campaignId, runId } = await setupRun(pool, pct);
      // 1% of -100 000 = 1000 > 100: diff 1000 matches (negative amounts use |amount|), 1001 does not.
      const l = await tx(pool, campaignId, { side: 'ledger', ref: 'P', amount: -100_000 });
      const b = await tx(pool, campaignId, { side: 'bank', ref: 'P', amount: -101_000 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'Q', amount: 100_000 });
      await tx(pool, campaignId, { side: 'bank', ref: 'Q', amount: 101_001 });
      // Small amount: 1% of 5000 = 50 < 100, so the absolute tolerance still applies.
      const ls = await tx(pool, campaignId, { side: 'ledger', ref: 'S', amount: 5_000 });
      const bs = await tx(pool, campaignId, { side: 'bank', ref: 'S', amount: 5_100 });
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 2 });
      expect(await pairs(pool)).toEqual([
        { l, b },
        { l: ls, b: bs },
      ]);
      // Same data with amountPct 0: only the absolute tolerance.
      const other = await setupRun(pool);
      await tx(pool, other.campaignId, { side: 'ledger', ref: 'P', amount: -100_000 });
      await tx(pool, other.campaignId, { side: 'bank', ref: 'P', amount: -101_000 });
      expect(await runPass2(ctx(pool), job(other.runId, other.campaignId, FEB, '2001'))).toEqual({ matched: 0 });
    }));

  it('excludes rows already in an active match (pass 1 output, validated) and other campaigns', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const other = await setupRun(pool);
      await tx(pool, other.campaignId, { side: 'ledger' });
      await tx(pool, other.campaignId, { side: 'bank', amount: 10_010 });
      // Pass 1 pairs (l, b1) exactly; b2 would be a tolerance candidate of l but l is taken.
      const l = await tx(pool, campaignId, { side: 'ledger', ref: 'E' });
      const b1 = await tx(pool, campaignId, { side: 'bank', ref: 'E' });
      await tx(pool, campaignId, { side: 'bank', ref: 'E', amount: 10_010 });
      await runPass1(ctx(pool), job1(runId, campaignId, 0));
      expect(await pairs(pool)).toEqual([{ l, b: b1 }]);
      // A validated match keeps its rows out.
      const vl = await tx(pool, campaignId, { side: 'ledger', ref: 'V' });
      const vb = await tx(pool, campaignId, { side: 'bank', ref: 'V', amount: 10_020 });
      await tx(pool, campaignId, { side: 'bank', ref: 'V', amount: 10_010 });
      const m = await pool.query(
        `INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 0, 1, 'validated', 'one_to_one') RETURNING id`,
        [campaignId],
      );
      await pool.query(
        `INSERT INTO match_items (match_id, transaction_id, campaign_id, side) VALUES ($1, $2, $4, 'ledger'), ($1, $3, $4, 'bank')`,
        [m.rows[0].id, vl, vb, campaignId],
      );
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 0 });
      const byCampaign = await pool.query(`SELECT campaign_id, count(*)::int AS n FROM matches GROUP BY 1 ORDER BY 1`);
      expect(byCampaign.rows).toEqual([{ campaign_id: campaignId, n: 2 }]);
    }));

  it('re-running the same job (directly and via the registered handler) yields identical rows', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      for (let i = 0; i < 5; i++) {
        await tx(pool, campaignId, { side: 'ledger', ref: `R${i}`, date: `2025-02-0${i + 1}` });
        await tx(pool, campaignId, { side: 'bank', ref: `R${i}`, amount: 10_000 + i, date: `2025-02-0${i + 2}` });
      }
      const snap = async () =>
        (
          await pool.query(
            `SELECT m.run_id, m.job_id, m.pass, m.score, m.status, m.kind, mi.transaction_id, mi.side, mi.active
             FROM matches m JOIN match_items mi ON mi.match_id = m.id ORDER BY mi.transaction_id`,
          )
        ).rows;
      await runPass2(ctx(pool), job(runId, campaignId, FEB));
      const first = await snap();
      expect(first).toHaveLength(10);
      expect(await runPass2(ctx(pool), job(runId, campaignId, FEB))).toEqual({ matched: 5 });
      await handlers.pass2!(ctx(pool), job(runId, campaignId, FEB));
      expect(await snap()).toEqual(first);
      expect((await pool.query('SELECT count(*)::int AS n FROM matches')).rows[0].n).toBe(5);
    }));

  it('rejects a malformed month or an unknown run', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await expect(runPass2(ctx(pool), job(runId, campaignId, '2025-02-15'))).rejects.toThrow(/month/);
      await expect(runPass2(ctx(pool), job(runId, campaignId, '2025-13-01'))).rejects.toThrow(/month/);
      await expect(runPass2(ctx(pool), job('999999', campaignId, FEB))).rejects.toThrow(/run/);
    }));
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

describe('runPass2 at scale', () => {
  it('200k rows: index plan (no seq scan), same-phase months concurrently, exactly the tolerance units', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await seedSynthetic(pool, campaignId, 200_000);
      await pool.query('VACUUM ANALYZE transactions');
      for (let b = 0; b < 64; b++) await runPass1(ctx(pool), job1(runId, campaignId, b));

      const c = await pool.connect();
      await c.query('BEGIN');
      for (const s of PASS_SETTINGS) await c.query(s);
      await c.query('TRUNCATE match_items, matches'); // empty-then-filled match_items: the stale-stats case
      const plan = await c.query(`EXPLAIN ${PASS2_SQL}`, pass2Params(job(runId, campaignId, '2024-06-01'), defaultRuleSet));
      await c.query('ROLLBACK');
      c.release();
      const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).not.toMatch(/Seq Scan/);
      expect(text).toMatch(/Index Only Scan using transactions_pass2_idx on transactions/);
      expect(text).toMatch(/SubPlan[\s\S]*Index Only Scan using match_items_active_tx_uq/);

      const t0 = performance.now();
      let id = 3000;
      for (const phase of await monthsByPhase(pool, campaignId)) {
        for (let i = 0; i < phase.length; i += 6) {
          await Promise.all(phase.slice(i, i + 6).map((m) => runPass2(ctx(pool), job(runId, campaignId, m, String(id++)))));
        }
      }
      console.log(`PERF pass2 200k: ${id - 3000} month jobs ${(performance.now() - t0).toFixed(0)} ms`);

      // Synthetic units 55-66 (amount diff 1..100, date shift 1..3) are the only tolerance pairs.
      const expected = await pool.query(
        `SELECT count(*)::int AS n FROM transactions WHERE campaign_id = $1 AND side = 'ledger'
         AND substr(external_id, 2)::bigint % 100 BETWEEN 55 AND 66`,
        [campaignId],
      );
      const got = await pool.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE l.external_id <> b.external_id)::int AS bad FROM matches m
         JOIN match_items li ON li.match_id = m.id AND li.side = 'ledger' JOIN transactions l ON l.id = li.transaction_id
         JOIN match_items bi ON bi.match_id = m.id AND bi.side = 'bank' JOIN transactions b ON b.id = bi.transaction_id
         WHERE m.pass = 2`,
      );
      expect(expected.rows[0].n).toBeGreaterThan(10_000);
      expect(got.rows[0]).toEqual({ n: expected.rows[0].n, bad: 0 });
    }), 180_000);

  it('generated 20k dataset: every amountDiff/dateShift pair matched, nothing else (100% precision)', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'pass2-truth-'));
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
        for (let b = 0; b < 64; b++) await runPass1(ctx(pool), job1(runId, campaignId, b));
        let id = 3000;
        for (const phase of await monthsByPhase(pool, campaignId)) {
          await Promise.all(phase.map((m) => runPass2(ctx(pool), job(runId, campaignId, m, String(id++)))));
        }

        const truth = (await readFile(gen.truthPath, 'utf8')).trim().split('\n').slice(1).map((l) => l.split(','));
        const tol = new Map<string, string>(); // bank ext id -> ledger ext id
        for (const [l, b, cat] of truth) if (cat === 'amountDiff' || cat === 'dateShift') tol.set(b!, l!);
        const ambiguousBanks = new Set(truth.filter((r) => r[2] === 'ambiguous').map((r) => r[1]!));
        expect(tol.size).toBeGreaterThan(0);
        expect(ambiguousBanks.size).toBeGreaterThan(0);

        const { rows: matched } = await pool.query(
          `SELECT l.external_id AS l, b.external_id AS b FROM matches m
           JOIN match_items li ON li.match_id = m.id AND li.side = 'ledger' JOIN transactions l ON l.id = li.transaction_id
           JOIN match_items bi ON bi.match_id = m.id AND bi.side = 'bank' JOIN transactions b ON b.id = bi.transaction_id
           WHERE m.run_id = $1 AND m.pass = 2`,
          [runId],
        );
        // Precision: every pass-2 pair is a truth tolerance pair; recall: all of them.
        expect(matched.filter((p) => tol.get(p.b) !== p.l)).toEqual([]);
        expect(matched.length).toBe(tol.size);
        expect(matched.filter((p) => ambiguousBanks.has(p.b))).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }), 120_000);
});
