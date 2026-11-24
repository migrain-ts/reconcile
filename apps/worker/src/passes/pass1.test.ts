import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { defaultRuleSet } from '@reconcile/core';
import type { Job } from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { defaultMix, generateDataset } from '@reconcile/bench';
import { importFile, presets, registerImport } from '@reconcile/ingest';
import { handlers } from '../handlers/index.js';
import { PASS1_SETTINGS, PASS1_SQL, runPass1 } from './pass1.js';
import { seedSynthetic } from './synthetic.js';

const ctx = (pool: Pool) => ({ pool, workerId: 'w', logger: { info() {}, warn() {}, error() {} } });

async function setupRun(pool: Pool): Promise<{ campaignId: string; runId: string }> {
  const c = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  const r = await pool.query(
    `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot) VALUES ($1, 'running', $2) RETURNING id`,
    [c.rows[0].id, JSON.stringify(defaultRuleSet)],
  );
  return { campaignId: c.rows[0].id, runId: r.rows[0].id };
}

const job = (runId: string, campaignId: string, bucket: number, id = String(1000 + bucket)): Job => ({
  id,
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
  bucket?: number;
  campaignId?: string;
}

async function tx(pool: Pool, campaignId: string, t: TxIn): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, bucket)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [t.campaignId ?? campaignId, t.side, t.amount ?? 1050, t.currency ?? 'EUR', t.date ?? '2025-02-01', t.ref ?? 'R1', t.bucket ?? 0],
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

describe('runPass1', () => {
  it('1 ledger + 1 bank with the same key -> 1 auto match with 2 items', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const l = await tx(pool, campaignId, { side: 'ledger' });
      const b = await tx(pool, campaignId, { side: 'bank' });
      expect(await runPass1(ctx(pool), job(runId, campaignId, 0))).toEqual({ matched: 1 });
      const m = await pool.query('SELECT * FROM matches');
      expect(m.rows).toHaveLength(1);
      expect(m.rows[0]).toMatchObject({
        campaign_id: campaignId,
        run_id: runId,
        job_id: '1000',
        pass: 1,
        score: 1,
        status: 'auto',
        kind: 'one_to_one',
      });
      const items = await pool.query('SELECT match_id, transaction_id, campaign_id, side, active FROM match_items ORDER BY side');
      expect(items.rows).toEqual([
        { match_id: m.rows[0].id, transaction_id: b, campaign_id: campaignId, side: 'bank', active: true },
        { match_id: m.rows[0].id, transaction_id: l, campaign_id: campaignId, side: 'ledger', active: true },
      ]);
    }));

  it('3 ledger + 2 bank with the same key -> 2 ordinal matches, highest ledger id left over', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const b1 = await tx(pool, campaignId, { side: 'bank' });
      const l1 = await tx(pool, campaignId, { side: 'ledger' });
      const l2 = await tx(pool, campaignId, { side: 'ledger' });
      const b2 = await tx(pool, campaignId, { side: 'bank' });
      await tx(pool, campaignId, { side: 'ledger' });
      expect(await runPass1(ctx(pool), job(runId, campaignId, 0))).toEqual({ matched: 2 });
      expect(await pairs(pool)).toEqual([
        { l: l1, b: b1 },
        { l: l2, b: b2 },
      ]);
    }));

  it('empty references never match; different currency, amount or date never match', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', ref: '' });
      await tx(pool, campaignId, { side: 'bank', ref: '' });
      await tx(pool, campaignId, { side: 'ledger', ref: 'C' });
      await tx(pool, campaignId, { side: 'bank', ref: 'C', currency: 'USD' });
      await tx(pool, campaignId, { side: 'ledger', ref: 'A' });
      await tx(pool, campaignId, { side: 'bank', ref: 'A', amount: 1051 });
      await tx(pool, campaignId, { side: 'ledger', ref: 'D' });
      await tx(pool, campaignId, { side: 'bank', ref: 'D', date: '2025-02-02' });
      await tx(pool, campaignId, { side: 'ledger', ref: 'X' });
      await tx(pool, campaignId, { side: 'bank', ref: 'Y' });
      expect(await runPass1(ctx(pool), job(runId, campaignId, 0))).toEqual({ matched: 0 });
      expect((await pool.query('SELECT count(*)::int AS n FROM matches')).rows[0].n).toBe(0);
    }));

  it('leaves other campaigns and other buckets untouched; excludes transactions already actively matched', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const other = await setupRun(pool);
      await tx(pool, campaignId, { side: 'ledger', campaignId: other.campaignId });
      await tx(pool, campaignId, { side: 'bank', campaignId: other.campaignId });
      await tx(pool, campaignId, { side: 'ledger', bucket: 1 });
      await tx(pool, campaignId, { side: 'bank', bucket: 1 });
      // A hand-validated match keeps its transactions out of pass 1.
      const vl = await tx(pool, campaignId, { side: 'ledger', ref: 'V' });
      const vb = await tx(pool, campaignId, { side: 'bank', ref: 'V' });
      const vl2 = await tx(pool, campaignId, { side: 'ledger', ref: 'V' });
      const m = await pool.query(
        `INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 0, 1, 'validated', 'one_to_one') RETURNING id`,
        [campaignId],
      );
      await pool.query(
        `INSERT INTO match_items (match_id, transaction_id, campaign_id, side) VALUES ($1, $2, $4, 'ledger'), ($1, $3, $4, 'bank')`,
        [m.rows[0].id, vl, vb, campaignId],
      );
      const vb2 = await tx(pool, campaignId, { side: 'bank', ref: 'V' });
      expect(await runPass1(ctx(pool), job(runId, campaignId, 0))).toEqual({ matched: 1 });
      expect((await pairs(pool)).filter((p) => p.l !== vl)).toEqual([{ l: vl2, b: vb2 }]);
      const byCampaign = await pool.query(`SELECT campaign_id, count(*)::int AS n FROM matches GROUP BY 1 ORDER BY 1`);
      expect(byCampaign.rows).toEqual([{ campaign_id: campaignId, n: 2 }]);
    }));

  it('re-running the same job yields identical rows, no unique violation', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      for (let i = 0; i < 5; i++) {
        await tx(pool, campaignId, { side: 'ledger', ref: `R${i}` });
        await tx(pool, campaignId, { side: 'bank', ref: `R${i}` });
      }
      const snap = async () =>
        (
          await pool.query(
            `SELECT m.run_id, m.job_id, m.pass, m.score, m.status, m.kind, mi.transaction_id, mi.side, mi.active
             FROM matches m JOIN match_items mi ON mi.match_id = m.id ORDER BY mi.transaction_id`,
          )
        ).rows;
      await runPass1(ctx(pool), job(runId, campaignId, 0));
      const first = await snap();
      expect(await runPass1(ctx(pool), job(runId, campaignId, 0))).toEqual({ matched: 5 });
      await handlers.pass1!(ctx(pool), job(runId, campaignId, 0));
      expect(await snap()).toEqual(first);
      expect((await pool.query('SELECT count(*)::int AS n FROM matches')).rows[0].n).toBe(5);
      expect((await pool.query('SELECT count(*)::int AS n FROM match_items')).rows[0].n).toBe(10);
    }));

  it('rejects a bucket outside the run rule snapshot', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      await expect(runPass1(ctx(pool), job(runId, campaignId, 64))).rejects.toThrow(/bucket/);
      await expect(runPass1(ctx(pool), job('999999', campaignId, 0))).rejects.toThrow(/run/);
    }));
});

describe('runPass1 at scale', () => {
  it('concurrent bucket jobs do not conflict; 200k rows: per bucket < 5 s, index plan, all 64 buckets', () =>
    withTestDb(async (pool) => {
      const { campaignId, runId } = await setupRun(pool);
      const seeded = await seedSynthetic(pool, campaignId, 200_000);
      await pool.query('VACUUM ANALYZE transactions');

      const c = await pool.connect();
      await c.query('BEGIN');
      for (const s of PASS1_SETTINGS) await c.query(s);
      await c.query('TRUNCATE match_items, matches'); // empty-then-filled match_items: the stale-stats case
      const plan = await c.query(`EXPLAIN ${PASS1_SQL}`, [campaignId, 3, runId, '1003']);
      await c.query('ROLLBACK');
      c.release();
      const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).not.toMatch(/Seq Scan on transactions/);
      expect(text).toMatch(/(Index Only Scan|Index Scan) using \w+ on transactions|Bitmap Heap Scan on transactions/);
      expect(text).toMatch(/SubPlan[\s\S]*Index Only Scan using match_items_active_tx_uq/);

      const t0 = performance.now();
      await runPass1(ctx(pool), job(runId, campaignId, 0));
      const one = performance.now() - t0;
      expect(one).toBeLessThan(5000);

      // 63 remaining buckets, 8 at a time concurrently.
      const t1 = performance.now();
      for (let start = 1; start < 64; start += 8) {
        const batch = Array.from({ length: Math.min(8, 64 - start) }, (_, i) => start + i);
        await Promise.all(batch.map((b) => runPass1(ctx(pool), job(runId, campaignId, b))));
      }
      const all = performance.now() - t1;
      console.log(`PERF pass1 200k: bucket 0 ${one.toFixed(0)} ms, 63 buckets ${all.toFixed(0)} ms`);
      expect(all).toBeLessThan(60_000);

      const n = await pool.query(`SELECT count(*)::int AS n FROM matches WHERE run_id = $1`, [runId]);
      expect(n.rows[0].n).toBe(seeded.exactPairs);
      // Every match pairs two rows of the same synthetic unit and same key.
      const bad = await pool.query(
        `SELECT count(*)::int AS n FROM match_items li
         JOIN match_items bi ON bi.match_id = li.match_id AND bi.side = 'bank'
         JOIN transactions l ON l.id = li.transaction_id JOIN transactions b ON b.id = bi.transaction_id
         WHERE li.side = 'ledger' AND (l.external_id <> b.external_id OR l.bucket <> b.bucket)`,
      );
      expect(bad.rows[0].n).toBe(0);
    }), 180_000);

  it('matches every exact truth pair of a generated 20k dataset with 100% precision', () =>
    withTestDb(async (pool) => {
      const dir = await mkdtemp(join(tmpdir(), 'pass1-truth-'));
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
        for (let b = 0; b < 64; b++) await runPass1(ctx(pool), job(runId, campaignId, b));

        const truth = (await readFile(gen.truthPath, 'utf8')).trim().split('\n').slice(1).map((l) => l.split(','));
        const exact = new Map<string, string>(); // bank ext id -> ledger ext id
        for (const [l, b, cat] of truth) if (cat === 'exact') exact.set(b!, l!);
        const dups = truth.filter((r) => r[2] === 'duplicate').map((r) => r[0]!);
        expect(exact.size).toBeGreaterThan(0);
        expect(dups.length).toBeGreaterThan(0);
        // Original ledger line of each duplicate copy: same key, other id.
        const orig = await pool.query(
          `SELECT d.external_id AS dup, o.external_id AS orig FROM transactions d
           JOIN transactions o ON o.campaign_id = d.campaign_id AND o.side = 'ledger' AND o.id <> d.id
             AND o.currency = d.currency AND o.amount_minor = d.amount_minor
             AND o.reference_norm = d.reference_norm AND o.booked_on = d.booked_on
           WHERE d.campaign_id = $1 AND d.side = 'ledger' AND d.external_id = ANY($2)`,
          [campaignId, dups],
        );
        expect(orig.rows).toHaveLength(dups.length);
        const copyOf = new Map<string, string>(orig.rows.map((r) => [r.dup, r.orig]));

        const { rows: matched } = await pool.query(
          `SELECT l.external_id AS l, b.external_id AS b FROM matches m
           JOIN match_items li ON li.match_id = m.id AND li.side = 'ledger' JOIN transactions l ON l.id = li.transaction_id
           JOIN match_items bi ON bi.match_id = m.id AND bi.side = 'bank' JOIN transactions b ON b.id = bi.transaction_id
           WHERE m.run_id = $1 AND m.pass = 1`,
          [runId],
        );
        // Precision: every pass-1 pair is a truth exact pair (or the duplicate copy of its ledger line).
        const wrong = matched.filter((p) => exact.get(p.b) !== (copyOf.get(p.l) ?? p.l));
        expect(wrong).toEqual([]);
        // Recall: every exact truth pair is matched, each bank id once.
        expect(new Set(matched.map((p) => p.b)).size).toBe(matched.length);
        expect(matched.length).toBe(exact.size);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }), 120_000);
});
