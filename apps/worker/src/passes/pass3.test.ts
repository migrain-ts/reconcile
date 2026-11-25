import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { defaultRuleSet, scoreCandidate, similarity, type RuleSet } from '@reconcile/core';
import { monthParity, type Job } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { defaultMix, generateDataset } from '@reconcile/bench';
import { importFile, presets, registerImport } from '@reconcile/ingest';
import { handlers } from '../handlers/index.js';
import { BANK_WINDOW_SQL, LEDGER_CURSOR_SQL, runPass3, scoreUpperBound } from './pass3.js';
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

const fuzzy = (over: Partial<RuleSet['passes']['fuzzy']>): RuleSet => ({
  ...defaultRuleSet,
  passes: { ...defaultRuleSet.passes, fuzzy: { ...defaultRuleSet.passes.fuzzy, ...over } },
});

const job = (runId: string, campaignId: string, month: string, id = '4000', kind: Job['kind'] = 'pass3'): Job => ({
  id,
  runId,
  campaignId,
  kind,
  phase: (kind === 'pass3' ? 4 : 2) + monthParity(month),
  params: { month },
  attempts: 1,
});

interface TxIn {
  side: 'ledger' | 'bank';
  amount?: number;
  currency?: string;
  date?: string;
  ref?: string;
  cp?: string;
  label?: string;
}

async function tx(pool: Pool, campaignId: string, t: TxIn): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, counterparty_norm, label_norm, bucket)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0) RETURNING id`,
    [
      campaignId,
      t.side,
      t.amount ?? 10_000,
      t.currency ?? 'EUR',
      t.date ?? '2025-02-10',
      t.ref ?? '',
      t.cp ?? 'acme sarl',
      t.label ?? 'vir sepa acme sarl facture 1234',
    ],
  );
  return rows[0].id;
}

/** Active matches with their sorted ledger / bank ids. */
async function matches(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT m.pass, m.status, m.kind, m.job_id, m.run_id,
            array_agg(mi.transaction_id ORDER BY mi.transaction_id) FILTER (WHERE mi.side = 'ledger') AS l,
            array_agg(mi.transaction_id ORDER BY mi.transaction_id) FILTER (WHERE mi.side = 'bank') AS b
     FROM matches m JOIN match_items mi ON mi.match_id = m.id AND mi.active
     GROUP BY m.id ORDER BY 6`,
  );
  return rows;
}

async function anomalies(pool: Pool) {
  const { rows } = await pool.query(
    `SELECT type, job_id, run_id, status, transaction_ids, details FROM anomalies ORDER BY transaction_ids`,
  );
  return rows;
}

/** Invariant: transaction ids in more than one active match_item (must be empty). */
async function duplicatedActiveItems(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT transaction_id FROM match_items WHERE active GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`,
  );
  return rows.map((r) => r.transaction_id);
}

const FEB = '2025-02-01';

describe('scoreUpperBound', () => {
  it('is never below scoreCandidate, with or without the exact counterparty similarity (random pairs, several configs)', () => {
    let s = 12345;
    const rnd = (): number => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
    const words = ['', 'acme', 'acme sa', 'carte 12/03 acme', 'bolt', 'bolt sarl', 'zz'];
    const refs = ['', 'r1', 'r2'];
    const tx = (side: 'ledger' | 'bank') => {
      const d = `2024-03-${String(1 + Math.floor(rnd() * 28)).padStart(2, '0')}`;
      return {
        id: '1', side, externalId: null, amountMinor: BigInt(Math.floor(rnd() * 2000) - 1000), currency: 'EUR', bookedOn: d,
        referenceNorm: pick(refs), counterpartyNorm: pick(words), labelNorm: pick(words), dedupKey: '', bucket: 0,
        day: Date.parse(`${d}T00:00:00Z`) / 86_400_000,
      };
    };
    const configs = [
      defaultRuleSet.passes.fuzzy,
      { ...defaultRuleSet.passes.fuzzy, dateWindowDays: 0 },
      { ...defaultRuleSet.passes.fuzzy, amountScaleMinor: 1, weights: { amount: 1, date: 0.3, reference: 0, counterparty: 0.7, label: 0.2 } },
    ];
    for (const f of configs) {
      for (let i = 0; i < 20_000; i++) {
        const [l, b] = [tx('ledger'), tx('bank')];
        const exact = scoreCandidate(l, b, f);
        expect(scoreUpperBound(l, b, f)).toBeGreaterThanOrEqual(exact.score);
        // second stage: the exact counterparty similarity known, only the label taken as 1
        const cp = similarity(l.counterpartyNorm, b.counterpartyNorm);
        expect(cp).toBe(exact.components.counterparty);
        expect(scoreUpperBound(l, b, f, cp)).toBeGreaterThanOrEqual(exact.score);
        expect(scoreUpperBound(l, b, f, cp)).toBeLessThanOrEqual(scoreUpperBound(l, b, f));
      }
    }
  });
});

describe('runPass3', () => {
  it('noisy label but same reference/amount/date/counterparty -> auto; no reference -> proposed', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l = await tx(pool, campaignId, { side: 'ledger', ref: 'INV42', label: 'vir sepa acme sarl facture 1234' });
      const b = await tx(pool, campaignId, { side: 'bank', ref: 'INV42', label: 'vir sepa acme sarl factrue 1234' });
      const l2 = await tx(pool, campaignId, { side: 'ledger', amount: 777, date: '2025-02-20', cp: 'globex', label: 'prlv globex 99' });
      const b2 = await tx(pool, campaignId, { side: 'bank', amount: 777, date: '2025-02-21', cp: 'globex', label: 'prlv globex 99' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 1,
        proposed: 1,
        ambiguous: 0,
        oversizedBlocks: 0, oversizedGroups: 0, rows: 4,
      });
      expect(await matches(pool)).toEqual([
        { pass: 3, status: 'auto', kind: 'one_to_one', job_id: '4000', run_id: runId, l: [l], b: [b] },
        { pass: 3, status: 'proposed', kind: 'one_to_one', job_id: '4000', run_id: runId, l: [l2], b: [b2] },
      ]);
      const s = await pool.query(`SELECT score FROM matches ORDER BY score DESC`);
      expect(s.rows[0].score).toBeGreaterThanOrEqual(0.95);
      expect(s.rows[1].score).toBeGreaterThanOrEqual(0.7);
      expect(s.rows[1].score).toBeLessThan(0.95);
    }));

  it('empty references, labels and counterparties on both sides, only the amount equal -> no match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', cp: '', label: '' });
      await tx(pool, campaignId, { side: 'bank', cp: '', label: '' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 0,
        ambiguous: 0,
        oversizedBlocks: 0, oversizedGroups: 0, rows: 0,
      });
      expect(await matches(pool)).toEqual([]);
    }));

  it('two identical ledgers for one bank -> nothing matched, one ambiguous anomaly with the candidates', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l1 = await tx(pool, campaignId, { side: 'ledger' });
      const l2 = await tx(pool, campaignId, { side: 'ledger' });
      const b = await tx(pool, campaignId, { side: 'bank' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 0,
        ambiguous: 1,
        oversizedBlocks: 0, oversizedGroups: 0, rows: 0,
      });
      expect(await matches(pool)).toEqual([]);
      const a = await anomalies(pool);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ type: 'ambiguous', job_id: '4000', run_id: runId, status: 'open', transaction_ids: [l1, l2, b] });
      expect(a[0].details.reason).toBe('ambiguous_pair');
      expect(a[0].details.candidates.map((c: { ledgerId: string }) => c.ledgerId)).toEqual([l1, l2]);
    }));

  it('more than maxBlockSize candidates for a ledger -> oversizedBlocks + ambiguous anomaly, no match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool, fuzzy({ maxBlockSize: 2 }));
      const l = await tx(pool, campaignId, { side: 'ledger' });
      for (const amount of [10_000, 10_010, 10_020]) await tx(pool, campaignId, { side: 'bank', amount, cp: `x${amount}` });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 0,
        ambiguous: 0,
        oversizedBlocks: 1, oversizedGroups: 0, rows: 0,
      });
      expect(await matches(pool)).toEqual([]);
      const a = await anomalies(pool);
      expect(a).toMatchObject([{ type: 'ambiguous', job_id: '4000', transaction_ids: [l] }]);
      expect(a[0].details).toMatchObject({ reason: 'oversized_block', candidates: 3, maxBlockSize: 2 });
    }));

  it('group 10 + 20 + 30 = 60 (shared counterparty) -> one many_to_one and one one_to_many match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (const amount of [1_000, 2_000, 3_000]) ls.push(await tx(pool, campaignId, { side: 'ledger', amount, cp: 'acme' }));
      const b = await tx(pool, campaignId, { side: 'bank', amount: 6_000, cp: 'acme', label: 'vir acme' });
      const l = await tx(pool, campaignId, { side: 'ledger', amount: 600_000, cp: 'globex', date: '2025-02-20' });
      const bs = [];
      for (const amount of [100_000, 200_000, 300_000]) {
        bs.push(await tx(pool, campaignId, { side: 'bank', amount, cp: 'globex', date: '2025-02-22' }));
      }
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 2,
        ambiguous: 0,
        oversizedBlocks: 0, oversizedGroups: 0, rows: 8,
      });
      expect(await matches(pool)).toEqual([
        { pass: 3, status: 'proposed', kind: 'many_to_one', job_id: '4000', run_id: runId, l: ls, b: [b] },
        { pass: 3, status: 'proposed', kind: 'one_to_many', job_id: '4000', run_id: runId, l: [l], b: bs },
      ]);
      const s = await pool.query(`SELECT DISTINCT score FROM matches`);
      expect(s.rows).toEqual([{ score: 0.9 }]);
    }));

  it('two exact-sum groups for one target -> no match, ambiguous group anomaly', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (const amount of [1_000, 2_000, 3_000, 5_000]) ls.push(await tx(pool, campaignId, { side: 'ledger', amount, cp: 'acme' }));
      const b = await tx(pool, campaignId, { side: 'bank', amount: 6_000, cp: 'acme' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 0,
        ambiguous: 1,
        oversizedBlocks: 0, oversizedGroups: 0, rows: 0,
      });
      expect(await matches(pool)).toEqual([]);
      const a = await anomalies(pool);
      expect(a).toMatchObject([{ type: 'ambiguous', transaction_ids: [...ls, b] }]);
      expect(a[0].details).toEqual({ reason: 'ambiguous_group', target: b, groups: [[ls[0], ls[1], ls[2]], [ls[0], ls[3]]] });
    }));

  it('N:1 over several days: 3 ledgers on 3 days sum to one bank -> one many_to_one match, for pages 1, 3, 1000', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (const [amount, date] of [
        [1_000, '2025-02-10'],
        [2_000, '2025-02-12'],
        [3_000, '2025-02-14'],
      ] as const) {
        ls.push(await tx(pool, campaignId, { side: 'ledger', amount, date, ref: 'G1', cp: `c${amount}` }));
      }
      const b = await tx(pool, campaignId, { side: 'bank', amount: 6_000, date: '2025-02-12', ref: 'G1', cp: 'bank' });
      for (const page of [1, 3, 1000]) {
        expect(await runPass3(ctx(pool), job(runId, campaignId, FEB), { page })).toEqual({
          auto: 0,
          proposed: 1,
          ambiguous: 0,
          oversizedBlocks: 0,
          oversizedGroups: 0, rows: 4,
        });
        expect(await matches(pool)).toEqual([
          { pass: 3, status: 'proposed', kind: 'many_to_one', job_id: '4000', run_id: runId, l: ls, b: [b] },
        ]);
      }
    }));

  it('a later-day ledger consumed by an N:1 group is not matched again on its own day (pages 1, 3, 1000)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (const [amount, date] of [
        [1_000, '2025-02-10'],
        [2_000, '2025-02-12'],
        [3_000, '2025-02-14'],
      ] as const) {
        ls.push(await tx(pool, campaignId, { side: 'ledger', amount, date, ref: 'G3', cp: `c${amount}` }));
      }
      const b1 = await tx(pool, campaignId, { side: 'bank', amount: 6_000, date: '2025-02-12', ref: 'G3', cp: 'bank' });
      // 1:1 candidate of the Feb 14 member (score 0.80 >= proposeScore).
      await tx(pool, campaignId, { side: 'bank', amount: 3_000, date: '2025-02-14', cp: 'c3000' });
      for (const page of [1, 3, 1000]) {
        expect(await runPass3(ctx(pool), job(runId, campaignId, FEB), { page })).toEqual({
          auto: 0,
          proposed: 1,
          ambiguous: 0,
          oversizedBlocks: 0,
          oversizedGroups: 0, rows: 4,
        });
        expect(await matches(pool)).toEqual([
          { pass: 3, status: 'proposed', kind: 'many_to_one', job_id: '4000', run_id: runId, l: ls, b: [b1] },
        ]);
        expect(await duplicatedActiveItems(pool)).toEqual([]);
      }
    }));

  it('N:1 over several days with two valid combinations -> no match, one ambiguous_group anomaly', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (const [amount, date] of [
        [1_000, '2025-02-10'],
        [2_000, '2025-02-11'],
        [3_000, '2025-02-12'],
        [5_000, '2025-02-13'],
      ] as const) {
        ls.push(await tx(pool, campaignId, { side: 'ledger', amount, date, ref: 'G2', cp: `c${amount}` }));
      }
      const b = await tx(pool, campaignId, { side: 'bank', amount: 6_000, date: '2025-02-12', ref: 'G2', cp: 'bank' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB), { page: 1 })).toMatchObject({ proposed: 0, ambiguous: 1 });
      expect(await matches(pool)).toEqual([]);
      const a = await anomalies(pool);
      expect(a).toHaveLength(1);
      expect(a[0].details).toEqual({ reason: 'ambiguous_group', target: b, groups: [[ls[0], ls[1], ls[2]], [ls[0], ls[3]]] });
    }));

  it('more than 20 eligible group members -> oversizedGroups + oversized_group anomaly, no match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const ls = [];
      for (let i = 0; i < 21; i++) ls.push(await tx(pool, campaignId, { side: 'ledger', amount: 100 + i, cp: 'acme' }));
      const b = await tx(pool, campaignId, { side: 'bank', amount: 100_000, cp: 'acme' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual({
        auto: 0,
        proposed: 0,
        ambiguous: 0,
        oversizedBlocks: 0,
        oversizedGroups: 1, rows: 0,
      });
      expect(await matches(pool)).toEqual([]);
      const a = await anomalies(pool);
      expect(a).toMatchObject([{ type: 'ambiguous', job_id: '4000', transaction_ids: [b] }]);
      expect(a[0].details).toEqual({ reason: 'oversized_group', target: b, maxPool: 20 });
      expect(ls).toHaveLength(21);
    }));

  it('seam: two ledgers on adjacent days compete for one bank across fetch pages -> ambiguous, whatever the page', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l1 = await tx(pool, campaignId, { side: 'ledger', ref: 'S1', date: '2025-02-10' });
      const l2 = await tx(pool, campaignId, { side: 'ledger', ref: 'S1', date: '2025-02-11' });
      const b = await tx(pool, campaignId, { side: 'bank', ref: 'S1', date: '2025-02-11' });
      for (const page of [1, 2, 1000]) {
        expect(await runPass3(ctx(pool), job(runId, campaignId, FEB), { page })).toMatchObject({
          auto: 0,
          proposed: 0,
          ambiguous: 1,
        });
        expect(await matches(pool)).toEqual([]);
        const a = await anomalies(pool);
        expect(a).toMatchObject([{ transaction_ids: [l1, l2, b] }]);
        expect(a[0].details.reason).toBe('ambiguous_pair');
      }
    }));

  it('results are identical for page sizes 1, 3, 50 and 1000 (blocks never depend on the fetch size)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      // Dense collisions: few amounts, few counterparties, a few references, dates over February.
      for (const side of ['ledger', 'bank']) {
        await pool.query(
          `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm,
                                     counterparty_norm, label_norm, bucket)
           SELECT $1, $2, 1000 + 7 * (abs(hashint8extended(g, CASE WHEN $2 = 'ledger' THEN 1 ELSE 2 END)) % 40),
                  CASE WHEN g % 6 = 0 THEN 'USD' ELSE 'EUR' END,
                  DATE '2025-02-01' + (abs(hashint8extended(g, CASE WHEN $2 = 'ledger' THEN 3 ELSE 4 END)) % 28)::int,
                  CASE WHEN g % 4 = 0 THEN 'R' || (g % 30) ELSE '' END,
                  'cp ' || (g % 9), 'vir sepa cp ' || (g % 9) || ' ' || (g % 13), 0
           FROM generate_series(1, 300) g`,
          [campaignId, side],
        );
      }
      const snap = async () =>
        JSON.stringify({
          m: (
            await pool.query(
              `SELECT m.status, m.kind, m.score,
                      array_agg(mi.transaction_id ORDER BY mi.transaction_id) FILTER (WHERE mi.side = 'ledger') AS l,
                      array_agg(mi.transaction_id ORDER BY mi.transaction_id) FILTER (WHERE mi.side = 'bank') AS b
               FROM matches m JOIN match_items mi ON mi.match_id = m.id GROUP BY m.id ORDER BY 4, 5`,
            )
          ).rows,
          a: (await pool.query(`SELECT transaction_ids, details FROM anomalies ORDER BY transaction_ids, details::text`)).rows,
        });
      const results = [];
      const snaps = [];
      for (const page of [1000, 1, 3, 50]) {
        results.push(await runPass3(ctx(pool), job(runId, campaignId, FEB), { page }));
        snaps.push(await snap());
        expect(await duplicatedActiveItems(pool)).toEqual([]);
      }
      console.log('PAGE-independence', JSON.stringify(results[0]));
      expect(results[0]!.proposed + results[0]!.auto).toBeGreaterThan(20);
      expect(results[0]!.ambiguous).toBeGreaterThan(5);
      for (let i = 1; i < 4; i++) {
        expect(results[i]).toEqual(results[0]);
        expect(snaps[i]).toBe(snaps[0]);
      }
    }));

  it('re-running the job (directly and via the handler) yields identical matches and anomalies; validated kept', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      for (let i = 0; i < 4; i++) {
        await tx(pool, campaignId, { side: 'ledger', amount: 5_000 + i * 1_000, cp: `cp${i}`, date: `2025-02-0${i + 1}` });
        await tx(pool, campaignId, { side: 'bank', amount: 5_000 + i * 1_000, cp: `cp${i}`, date: `2025-02-0${i + 2}` });
      }
      await tx(pool, campaignId, { side: 'ledger', amount: 50, cp: 'dup' });
      await tx(pool, campaignId, { side: 'ledger', amount: 50, cp: 'dup' });
      await tx(pool, campaignId, { side: 'bank', amount: 50, cp: 'dup' });
      const vl = await tx(pool, campaignId, { side: 'ledger', amount: 99, cp: 'val' });
      const vb = await tx(pool, campaignId, { side: 'bank', amount: 99, cp: 'val' });
      const m = await pool.query(
        `INSERT INTO matches (campaign_id, job_id, pass, score, status, kind) VALUES ($1, 4000, 3, 0.8, 'validated', 'one_to_one') RETURNING id`,
        [campaignId],
      );
      await pool.query(
        `INSERT INTO match_items (match_id, transaction_id, campaign_id, side) VALUES ($1, $2, $4, 'ledger'), ($1, $3, $4, 'bank')`,
        [m.rows[0].id, vl, vb, campaignId],
      );
      const snap = async () => ({
        m: (
          await pool.query(
            `SELECT m.run_id, m.job_id, m.pass, m.score, m.status, m.kind, mi.transaction_id, mi.side, mi.active
             FROM matches m JOIN match_items mi ON mi.match_id = m.id ORDER BY mi.transaction_id`,
          )
        ).rows,
        a: await anomalies(pool),
      });
      const first = await runPass3(ctx(pool), job(runId, campaignId, FEB));
      expect(first).toEqual({ auto: 0, proposed: 4, ambiguous: 1, oversizedBlocks: 0, oversizedGroups: 0, rows: 8 });
      const s1 = await snap();
      expect(s1.m).toHaveLength(10);
      expect(s1.a).toHaveLength(1);
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toEqual(first);
      await handlers.pass3!(ctx(pool), job(runId, campaignId, FEB));
      expect(await snap()).toEqual(s1);
      const n = await pool.query(`SELECT status, count(*)::int AS n FROM matches GROUP BY 1 ORDER BY 1`);
      expect(n.rows).toEqual([
        { status: 'proposed', n: 4 },
        { status: 'validated', n: 1 },
      ]);
    }));

  it('two same-parity months in parallel (window spilling over the month edges) -> no conflict, both matched', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      // Feb ledger 27th, bank 3 days later in March; Apr ledger 2nd, bank 3 days earlier in March.
      const lf = await tx(pool, campaignId, { side: 'ledger', date: '2025-02-27', cp: 'feb' });
      const bf = await tx(pool, campaignId, { side: 'bank', date: '2025-03-02', cp: 'feb' });
      const la = await tx(pool, campaignId, { side: 'ledger', date: '2025-04-02', cp: 'apr' });
      const ba = await tx(pool, campaignId, { side: 'bank', date: '2025-03-30', cp: 'apr' });
      const res = await Promise.all([
        runPass3(ctx(pool), job(runId, campaignId, FEB, '4001')),
        runPass3(ctx(pool), job(runId, campaignId, '2025-04-01', '4002')),
      ]);
      expect(res.map((r) => r.proposed)).toEqual([1, 1]);
      expect((await matches(pool)).map((m) => [m.job_id, m.l, m.b])).toEqual([
        ['4001', [lf], [bf]],
        ['4002', [la], [ba]],
      ]);
      // The March job (other phase, later) sees both banks taken.
      expect(await runPass3(ctx(pool), job(runId, campaignId, '2025-03-01', '4003'))).toMatchObject({ proposed: 0 });
    }));

  it('excludes rows in an active match and other campaigns; rejects a malformed month or an unknown run', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const other = await setupRun(pool);
      await tx(pool, other.campaignId, { side: 'bank' });
      await tx(pool, campaignId, { side: 'ledger' });
      expect(await runPass3(ctx(pool), job(runId, campaignId, FEB))).toMatchObject({ proposed: 0 });
      await expect(runPass3(ctx(pool), job(runId, campaignId, '2025-02-15'))).rejects.toThrow(/month/);
      await expect(runPass3(ctx(pool), job('999999', campaignId, FEB))).rejects.toThrow(/run/);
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

describe('runPass3 at scale', () => {
  it('200k rows: cursor and bank-window reads are index scans with match_items probes (no seq scan)', () =>
    withTestDb(async (pool) => {
      const { campaignId } = await setupRun(pool);
      await seedSynthetic(pool, campaignId, 200_000);
      await pool.query('VACUUM ANALYZE transactions');
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const s of PASS_SETTINGS) await c.query(s);
        await c.query('TRUNCATE match_items, matches'); // empty match_items: the stale-stats case
        const plans: string[] = [];
        for (const [sql, params] of [
          [LEDGER_CURSOR_SQL, [campaignId, '2024-06-01']],
          [BANK_WINDOW_SQL, [campaignId, 'EUR', '2024-05-25', '2024-06-08']],
        ] as const) {
          const plan = await c.query(`EXPLAIN ${sql}`, [...params]);
          plans.push(plan.rows.map((r) => r['QUERY PLAN']).join('\n'));
        }
        console.log(`EXPLAIN pass3 ledger cursor:\n${plans[0]}\nEXPLAIN pass3 bank window:\n${plans[1]}`);
        for (const text of plans) {
          expect(text).not.toMatch(/Seq Scan/);
          expect(text).toMatch(/Index Scan (using|on) transactions_pass2_idx/); // plain or bitmap
          expect(text).toMatch(/SubPlan[\s\S]*Index Only Scan using match_items_active_tx_uq/);
        }
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }), 120_000);

  it('200k residue rows in one month: RSS delta < 200 MB (streamed by cursor, sliding bank window)', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      // 100k ledger + 100k bank rows, all in June 2024, nothing matched before: 200k residue rows.
      for (const side of ['ledger', 'bank']) {
        await pool.query(
          `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm,
                                     counterparty_norm, label_norm, bucket)
           SELECT $1, $2, 1 + (abs(hashint8extended(g, 3)) % 5000000),
                  CASE WHEN g % 5 = 0 THEN 'USD' ELSE 'EUR' END,
                  DATE '2024-06-01' + (abs(hashint8extended(g, 4)) % 30)::int,
                  CASE WHEN $2 = 'ledger' THEN 'R' || g ELSE '' END,
                  'cp ' || (g % 3000), 'label ' || g || ' vir sepa ' || (g % 977), 0
           FROM generate_series(1, 100000) g`,
          [campaignId, side],
        );
      }
      await pool.query('VACUUM ANALYZE transactions');
      const before = process.memoryUsage().rss;
      let peak = before;
      const heap0 = process.memoryUsage().heapUsed;
      let heapPeak = heap0;
      const timer = setInterval(() => {
        const m = process.memoryUsage();
        peak = Math.max(peak, m.rss);
        heapPeak = Math.max(heapPeak, m.heapUsed);
      }, 20);
      const t0 = performance.now();
      try {
        const r = await runPass3(ctx(pool), job(runId, campaignId, '2024-06-01'));
        console.log(`PERF pass3 200k residue (one month): ${(performance.now() - t0).toFixed(0)} ms`, r);
        expect(r.proposed).toBeGreaterThan(90_000);
      } finally {
        clearInterval(timer);
      }
      peak = Math.max(peak, process.memoryUsage().rss);
      const deltaMb = (peak - before) / 1024 / 1024;
      const heapMb = (heapPeak - heap0) / 1024 / 1024;
      console.log(`MEM pass3 200k residue: RSS delta ${deltaMb.toFixed(1)} MB, heapUsed peak delta ${heapMb.toFixed(1)} MB`);
      expect(deltaMb).toBeLessThan(200);
    }), 300_000);

  it('generated 20k dataset after passes 1 and 2: precision >= 99%, recall floors, ambiguous units flagged and never matched', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'pass3-truth-'));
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
        for (let b = 0; b < 64; b++) {
          await handlers.pass1!(ctx(pool), { ...job(runId, campaignId, FEB, String(id++), 'pass1'), phase: 1, params: { bucket: b } });
        }
        const phases = await monthsByPhase(pool, campaignId);
        for (const kind of ['pass2', 'pass3'] as const) {
          for (const phase of phases) {
            await Promise.all(phase.map((m) => handlers[kind]!(ctx(pool), job(runId, campaignId, m, String(id++), kind))));
          }
        }

        const truth = (await readFile(gen.truthPath, 'utf8')).trim().split('\n').slice(1).map((l) => l.split(','));
        const key = (l: string[], b: string[]) => `${[...l].sort().join('|')}#${[...b].sort().join('|')}`;
        const truthCat = new Map<string, string>(truth.map(([l, b, cat]) => [key(l!.split('|'), b!.split('|')), cat!]));
        const ambiguousBanks = new Set(truth.filter((r) => r[2] === 'ambiguous').map((r) => r[1]!));
        const { rows } = await pool.query(
          `SELECT m.status, m.kind,
                  array_agg(t.external_id) FILTER (WHERE mi.side = 'ledger') AS l,
                  array_agg(t.external_id) FILTER (WHERE mi.side = 'bank') AS b
           FROM matches m JOIN match_items mi ON mi.match_id = m.id JOIN transactions t ON t.id = mi.transaction_id
           WHERE m.run_id = $1 AND m.pass = 3 GROUP BY m.id`,
          [runId],
        );
        const stats: Record<string, { auto: number; proposed: number; wrong: number }> = {};
        for (const r of rows) {
          const cat = truthCat.get(key(r.l, r.b)) ?? 'WRONG';
          const s = (stats[cat === 'WRONG' ? `wrong ${r.kind}` : cat] ??= { auto: 0, proposed: 0, wrong: 0 });
          s[r.status as 'auto' | 'proposed']++;
        }
        const units = (cat: string) => truth.filter((r) => r[2] === cat).length;
        const anomalies = await pool.query(`SELECT details->>'reason' AS reason, count(*)::int AS n FROM anomalies GROUP BY 1`);
        const onAmbiguous = (r: { b: string[] }) => r.b.some((b) => ambiguousBanks.has(b));
        console.log(
          'TRUTH pass3 20k',
          JSON.stringify({
            stats,
            units: { fuzzyLabel: units('fuzzyLabel'), oneToMany: units('oneToMany'), ambiguous: units('ambiguous') },
            matchesOnAmbiguousUnits: rows.filter(onAmbiguous).length,
            anomalies: anomalies.rows,
          }),
        );

        expect(await duplicatedActiveItems(pool)).toEqual([]);
        // Precision over every pass-3 match (auto + proposed).
        const ok = rows.filter((r) => truthCat.has(key(r.l, r.b))).length;
        expect(ok).toBeGreaterThanOrEqual(Math.ceil(rows.length * 0.99));
        // Ambiguous units: never matched, each one reported by an anomaly on its bank.
        expect(rows.filter(onAmbiguous)).toEqual([]);
        const flagged = await pool.query(
          `SELECT count(DISTINCT t.external_id)::int AS n FROM anomalies a
           JOIN transactions t ON t.id = ANY (a.transaction_ids) AND t.side = 'bank'
           WHERE t.external_id = ANY ($1::text[])`,
          [[...ambiguousBanks]],
        );
        expect(flagged.rows[0].n).toBe(units('ambiguous'));
        // Recall floors (measured: fuzzyLabel 91%, oneToMany 100%).
        const found = (cat: string) => (stats[cat]?.proposed ?? 0) + (stats[cat]?.auto ?? 0);
        expect(found('fuzzyLabel')).toBeGreaterThanOrEqual(Math.ceil(units('fuzzyLabel') * 0.85));
        expect(found('oneToMany')).toBeGreaterThanOrEqual(Math.ceil(units('oneToMany') * 0.95));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }), 180_000);
});
