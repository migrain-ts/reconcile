import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { defaultRuleSet } from '@reconcile/core';
import {
  createCampaign,
  getReport,
  rejectMatch,
  relaunchCampaign,
  resolveAnomaly,
  startRun,
  validateMatch,
  type Job,
} from '@reconcile/db';
import { withTestDb } from '@reconcile/db/testing';
import { handlers } from '../handlers/index.js';
import { runWorker } from '../runtime.js';
import { runFinalize } from './finalize.js';
import { runPass1 } from './pass1.js';
import { runPass2 } from './pass2.js';
import { runPass3 } from './pass3.js';

const logger = { info() {}, warn() {}, error() {} };
const ctx = (pool: Pool) => ({ pool, workerId: 'w', logger });

interface TxIn {
  side: 'ledger' | 'bank';
  amount: number;
  date?: string;
  ref?: string;
  cp: string;
}

async function tx(pool: Pool, campaignId: string, t: TxIn): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, counterparty_norm, label_norm, bucket)
     VALUES ($1, $2, $3, 'EUR', $4, $5, $6, $7, 0) RETURNING id`,
    [campaignId, t.side, t.amount, t.date ?? '2025-02-10', t.ref ?? '', t.cp, `vir ${t.cp}`],
  );
  return rows[0].id;
}

/** Runs the worker (real handlers) until the run is no longer running. */
async function drive(pool: Pool, runId: string): Promise<string> {
  const ac = new AbortController();
  const p = runWorker({ pool, handlers, concurrency: 2, leaseSeconds: 30, maxAttempts: 1, pollMs: 10, signal: ac.signal, logger });
  let status = 'running';
  for (let i = 0; i < 3000 && status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    status = (await pool.query('SELECT status FROM campaign_runs WHERE id = $1', [runId])).rows[0].status;
  }
  ac.abort();
  await p;
  return status;
}

/** Active match (id, pass, run) holding transaction `id`, or undefined. */
async function activeMatchOf(pool: Pool, id: string) {
  const { rows } = await pool.query(
    `SELECT m.id, m.pass, m.status, m.run_id FROM match_items mi JOIN matches m ON m.id = mi.match_id
     WHERE mi.transaction_id = $1 AND mi.active`,
    [id],
  );
  return rows[0];
}

async function itemsOf(pool: Pool, matchId: string) {
  const { rows } = await pool.query(
    `SELECT transaction_id, side, active FROM match_items WHERE match_id = $1 ORDER BY transaction_id`,
    [matchId],
  );
  return rows;
}

async function anomaliesOf(pool: Pool, type: string, ids: string[]) {
  const { rows } = await pool.query(
    `SELECT id, status, run_id FROM anomalies WHERE type = $1 AND transaction_ids = $2::bigint[] ORDER BY id`,
    [type, ids],
  );
  return rows;
}

/** Invariant: transaction ids in more than one active match_item (must be empty). */
async function duplicatedActiveItems(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(`SELECT transaction_id FROM match_items WHERE active GROUP BY 1 HAVING count(*) > 1`);
  return rows.map((r) => r.transaction_id);
}

describe('review then relaunch through the real handlers', () => {
  it('rejected pairs are never re-matched (R25), validated matches survive, resolved anomalies are not re-created (R26)', () =>
    withTestDb(async (pool) => {
      const { id: c } = await createCampaign(pool, { name: 'relaunch' });
      const L = (t: Omit<TxIn, 'side'>) => tx(pool, c, { side: 'ledger', ...t });
      const B = (t: Omit<TxIn, 'side'>) => tx(pool, c, { side: 'bank', ...t });
      const A = [await L({ amount: 50_000, ref: 'A', cp: 'alpha' }), await B({ amount: 50_000, ref: 'A', cp: 'alpha' })];
      const V = [await L({ amount: 60_000, ref: 'V', cp: 'victor' }), await B({ amount: 60_000, ref: 'V', cp: 'victor' })];
      const T = [await L({ amount: 70_000, ref: 'T', cp: 'tango' }), await B({ amount: 70_050, ref: 'T', cp: 'tango' })];
      const F = [await L({ amount: 80_000, cp: 'fox' }), await B({ amount: 80_000, date: '2025-02-11', cp: 'fox' })];
      const G = [
        await L({ amount: 300_000, cp: 'golf' }),
        await B({ amount: 100_000, cp: 'golf' }),
        await B({ amount: 200_000, cp: 'golf' }),
      ];
      const AMB = [await L({ amount: 90_000, cp: 'amb' }), await L({ amount: 90_000, cp: 'amb' }), await B({ amount: 90_000, cp: 'amb' })];
      const OL = await L({ amount: 11_000, ref: 'OL', cp: 'oscar' });
      const OB = await B({ amount: 13_000, cp: 'bravo' });
      await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [c]);

      // Run 1.
      const { runId: run1 } = await startRun(pool, c);
      expect(await drive(pool, run1)).toBe('completed');
      const mA = await activeMatchOf(pool, A[0]!);
      const mV = await activeMatchOf(pool, V[0]!);
      const mT = await activeMatchOf(pool, T[0]!);
      const mF = await activeMatchOf(pool, F[0]!);
      const mG = await activeMatchOf(pool, G[0]!);
      expect([mA.pass, mV.pass, mT.pass, mF.pass, mG.pass]).toEqual([1, 1, 2, 3, 3]);
      expect((await activeMatchOf(pool, A[1]!)).id).toBe(mA.id);
      const [amountDiff] = await anomaliesOf(pool, 'amount_diff', T);
      const [ambiguous] = await anomaliesOf(pool, 'ambiguous', AMB);
      const [orphanL] = await anomaliesOf(pool, 'orphan_ledger', [OL]);
      const [orphanB] = await anomaliesOf(pool, 'orphan_bank', [OB]);
      for (const a of [amountDiff, ambiguous, orphanL, orphanB]) expect(a).toMatchObject({ status: 'open', run_id: run1 });

      // Review.
      await rejectMatch(pool, mA.id);
      await rejectMatch(pool, mG.id);
      await validateMatch(pool, mV.id);
      const vItems = await itemsOf(pool, mV.id);
      await resolveAnomaly(pool, amountDiff.id, 'dismissed', 'frais bancaires');
      await resolveAnomaly(pool, ambiguous.id, 'dismissed');
      await resolveAnomaly(pool, orphanL.id, 'accepted');

      // Run 2.
      const { runId: run2 } = await relaunchCampaign(pool, c);
      expect(run2).not.toBe(run1);
      expect(await drive(pool, run2)).toBe('completed');

      // R25: the rejected pair and the rejected group are not matched again by any pass.
      for (const id of [...A, ...G]) expect(await activeMatchOf(pool, id)).toBeUndefined();
      // The other pairs are matched again by the same passes, in run 2.
      for (const [pair, pass] of [
        [T, 2],
        [F, 3],
      ] as const) {
        const m = await activeMatchOf(pool, pair[0]!);
        expect(m).toMatchObject({ pass, run_id: run2 });
        expect((await activeMatchOf(pool, pair[1]!)).id).toBe(m.id);
      }
      // The validated match survives with identical items.
      expect(await activeMatchOf(pool, V[0]!)).toMatchObject({ id: mV.id, status: 'validated', run_id: run1 });
      expect(await itemsOf(pool, mV.id)).toEqual(vItems);

      // R26: resolved anomalies are kept and not re-created; open ones are regenerated in run 2.
      expect(await anomaliesOf(pool, 'amount_diff', T)).toEqual([{ id: amountDiff.id, status: 'dismissed', run_id: run1 }]);
      expect(await anomaliesOf(pool, 'ambiguous', AMB)).toEqual([{ id: ambiguous.id, status: 'dismissed', run_id: run1 }]);
      expect(await anomaliesOf(pool, 'orphan_ledger', [OL])).toEqual([{ id: orphanL.id, status: 'accepted', run_id: run1 }]);
      const ob = await anomaliesOf(pool, 'orphan_bank', [OB]);
      expect(ob).toHaveLength(1);
      expect(ob[0]).toMatchObject({ status: 'open', run_id: run2 });
      expect(ob[0].id).not.toBe(orphanB.id);
      expect(await anomaliesOf(pool, 'orphan_ledger', [A[0]!])).toMatchObject([{ status: 'open', run_id: run2 }]);
      expect(await anomaliesOf(pool, 'orphan_bank', [A[1]!])).toMatchObject([{ status: 'open', run_id: run2 }]);
      const stale = await pool.query(`SELECT count(*)::int AS n FROM anomalies WHERE run_id = $1 AND status = 'open'`, [run1]);
      expect(stale.rows[0].n).toBe(0);

      // R27: the report counts the resolved anomalies kept from run 1 exactly once, plus run 2's open ones.
      // Run 2 residue: ledgers A, G, AMB x2 (+ OL, accepted, not re-created); banks A, G x2, AMB, OB.
      // F is proposed (no date_gap: only auto|validated); T's amount_diff and AMB's ambiguous are the dismissed ones.
      expect((await getReport(pool, c)).anomalies).toEqual({
        orphan_ledger: 5,
        orphan_bank: 5,
        duplicate: 0,
        amount_diff: 1,
        currency_diff: 0,
        date_gap: 0,
        ambiguous: 1,
      });

      expect(await duplicatedActiveItems(pool)).toEqual([]);
    }), 60_000);
});

describe('R27: a job replay keeps human-resolved anomalies', () => {
  async function setup(pool: Pool): Promise<{ c: string; run: string }> {
    const { id: c } = await createCampaign(pool, { name: 'r27' });
    const r = await pool.query(
      `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot, started_at) VALUES ($1, 'running', $2, now()) RETURNING id`,
      [c, JSON.stringify(defaultRuleSet)],
    );
    return { c, run: r.rows[0].id };
  }
  const job = (kind: Job['kind'], c: string, run: string, params: unknown): Job => ({
    id: '77',
    runId: run,
    campaignId: c,
    kind,
    phase: 6,
    params,
    attempts: 1,
  });
  const all = async (pool: Pool) =>
    (await pool.query(`SELECT id, type, status, note, transaction_ids FROM anomalies ORDER BY id`)).rows;

  it('finalize replay: the resolved orphan survives (same row, status, note), not re-created, count identical', () =>
    withTestDb(async (pool) => {
      const { c, run } = await setup(pool);
      const l = await tx(pool, c, { side: 'ledger', amount: 1_000, cp: 'x' });
      await tx(pool, c, { side: 'bank', amount: 99_000, cp: 'y' });
      await runFinalize(ctx(pool), job('finalize', c, run, {}));
      const [orphan] = await anomaliesOf(pool, 'orphan_ledger', [l]);
      await resolveAnomaly(pool, orphan.id, 'dismissed', 'connu');
      const before = await all(pool);
      await runFinalize(ctx(pool), job('finalize', c, run, {}));
      const after = await all(pool);
      expect(after).toHaveLength(before.length);
      expect(after.find((a) => a.id === orphan.id)).toMatchObject({ status: 'dismissed', note: 'connu' });
      expect(await anomaliesOf(pool, 'orphan_ledger', [l])).toEqual([{ id: orphan.id, status: 'dismissed', run_id: run }]);
    }));

  it('pass 3 replay: the dismissed ambiguous anomaly survives, not re-created, count identical', () =>
    withTestDb(async (pool) => {
      const { c, run } = await setup(pool);
      const ids = [
        await tx(pool, c, { side: 'ledger', amount: 90_000, cp: 'amb' }),
        await tx(pool, c, { side: 'ledger', amount: 90_000, cp: 'amb' }),
        await tx(pool, c, { side: 'bank', amount: 90_000, cp: 'amb' }),
      ];
      const month = { month: '2025-02-01' };
      expect(await runPass3(ctx(pool), job('pass3', c, run, month))).toMatchObject({ ambiguous: 1 });
      const [amb] = await anomaliesOf(pool, 'ambiguous', ids);
      await resolveAnomaly(pool, amb.id, 'dismissed');
      const before = await all(pool);
      await runPass3(ctx(pool), job('pass3', c, run, month));
      expect(await all(pool)).toEqual(before);
    }));
});

describe('R25 in each pass on its own', () => {
  async function setup(pool: Pool): Promise<{ c: string; run: string }> {
    const { id: c } = await createCampaign(pool, { name: 'r25' });
    const r = await pool.query(
      `INSERT INTO campaign_runs (campaign_id, status, rule_snapshot, started_at) VALUES ($1, 'running', $2, now()) RETURNING id`,
      [c, JSON.stringify(defaultRuleSet)],
    );
    return { c, run: r.rows[0].id };
  }
  const job = (kind: Job['kind'], c: string, run: string, id: string, params: unknown): Job => ({
    id,
    runId: run,
    campaignId: c,
    kind,
    phase: 1,
    params,
    attempts: 1,
  });
  const month = { month: '2025-02-01' };

  it('an exact pair rejected after pass 1 is matched by none of pass 1, 2, 3; its competitor pairs still are', () =>
    withTestDb(async (pool) => {
      const { c, run } = await setup(pool);
      const l1 = await tx(pool, c, { side: 'ledger', amount: 50_000, ref: 'A', cp: 'alpha' });
      const b1 = await tx(pool, c, { side: 'bank', amount: 50_000, ref: 'A', cp: 'alpha' });
      expect(await runPass1(ctx(pool), job('pass1', c, run, '1', { bucket: 0 }))).toEqual({ matched: 1 });
      await rejectMatch(pool, (await activeMatchOf(pool, l1)).id);
      expect(await runPass1(ctx(pool), job('pass1', c, run, '2', { bucket: 0 }))).toEqual({ matched: 0 });
      expect(await runPass2(ctx(pool), job('pass2', c, run, '3', month))).toEqual({ matched: 0 });
      expect(await runPass3(ctx(pool), job('pass3', c, run, '4', month))).toMatchObject({ auto: 0, proposed: 0, ambiguous: 0 });
      expect(await activeMatchOf(pool, l1)).toBeUndefined();
      expect(await activeMatchOf(pool, b1)).toBeUndefined();

      // A second bank with the same key: pass 1 pairs ordinally (l1 with b1, rejected -> dropped), so
      // l1 + b2 is left to pass 2, where the rejected pair is no candidate: l1 has one -> matched.
      const b2 = await tx(pool, c, { side: 'bank', amount: 50_000, ref: 'A', cp: 'alpha' });
      expect(await runPass1(ctx(pool), job('pass1', c, run, '5', { bucket: 0 }))).toEqual({ matched: 0 });
      expect(await runPass2(ctx(pool), job('pass2', c, run, '6', month))).toEqual({ matched: 1 });
      expect((await activeMatchOf(pool, b2)).id).toBe((await activeMatchOf(pool, l1)).id);
      expect(await activeMatchOf(pool, b1)).toBeUndefined();
      expect(await duplicatedActiveItems(pool)).toEqual([]);
    }));

  it('pass 3: a rejected 1:1 pair and a rejected group are not proposed again', () =>
    withTestDb(async (pool) => {
      const { c, run } = await setup(pool);
      const f = [
        await tx(pool, c, { side: 'ledger', amount: 80_000, cp: 'fox' }),
        await tx(pool, c, { side: 'bank', amount: 80_000, cp: 'fox' }),
      ];
      const g = [
        await tx(pool, c, { side: 'ledger', amount: 300_000, cp: 'golf' }),
        await tx(pool, c, { side: 'bank', amount: 100_000, cp: 'golf' }),
        await tx(pool, c, { side: 'bank', amount: 200_000, cp: 'golf' }),
      ];
      const first = await runPass3(ctx(pool), job('pass3', c, run, '1', month));
      expect(first.auto + first.proposed).toBe(2);
      await rejectMatch(pool, (await activeMatchOf(pool, f[0]!)).id);
      await rejectMatch(pool, (await activeMatchOf(pool, g[0]!)).id);
      expect(await runPass3(ctx(pool), job('pass3', c, run, '2', month))).toMatchObject({ auto: 0, proposed: 0, ambiguous: 0 });
      for (const id of [...f, ...g]) expect(await activeMatchOf(pool, id)).toBeUndefined();
    }));
});
