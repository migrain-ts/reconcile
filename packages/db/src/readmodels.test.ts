import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { anomaliesPage, matchesPage, runProgress, transactionsPage } from './readmodels.js';
import { withTestDb } from './testing.js';

async function campaign(pool: Pool): Promise<string> {
  return (await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`)).rows[0].id;
}

/** n rows of one side (clustered by side, like one import after the other). */
async function rows(pool: Pool, c: string, side: string, n: number): Promise<string[]> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
     SELECT $1, $2, g, 'EUR', '2025-01-01', 0 FROM generate_series(1, $3::int) g RETURNING id`,
    [c, side, n],
  );
  return rows.map((r) => r.id);
}

describe('read models', () => {
  it('transactionsPage: side ranges, merged order without side, cursor, matched (R22)', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const other = await campaign(pool);
      const ledger = await rows(pool, c, 'ledger', 5);
      await rows(pool, other, 'ledger', 3);
      const bank = await rows(pool, c, 'bank', 4);
      const all = [...ledger, ...bank];

      expect((await transactionsPage(pool, c, { limit: 100 })).map((t) => t.id)).toEqual(all);
      expect((await transactionsPage(pool, c, { limit: 3, cursor: ledger[3] })).map((t) => t.id)).toEqual([ledger[4], bank[0], bank[1]]);
      expect((await transactionsPage(pool, c, { side: 'bank', limit: 2 })).map((t) => t.id)).toEqual(bank.slice(0, 2));
      const t0 = (await transactionsPage(pool, c, { limit: 1 }))[0]!;
      expect(t0).toMatchObject({ id: ledger[0], side: 'ledger', amountMinor: '1', bookedOn: '2025-01-01', matched: false });

      const m = async (status: string, ids: string[]) => {
        const r = await pool.query(`INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 1, 1, $2, 'one_to_one') RETURNING id`, [c, status]);
        for (const id of ids) {
          await pool.query(`INSERT INTO match_items (match_id, transaction_id, campaign_id, side) SELECT $1, id, $2, side FROM transactions WHERE id = $3`, [r.rows[0].id, c, id]);
        }
      };
      await m('auto', [ledger[0]!, bank[0]!]);
      await m('proposed', [ledger[1]!, bank[1]!]); // proposed counts as unmatched
      expect((await transactionsPage(pool, c, { matched: true, limit: 100 })).map((t) => t.id)).toEqual([ledger[0], bank[0]]);
      const unmatched = await transactionsPage(pool, c, { matched: false, side: 'ledger', limit: 100 });
      expect(unmatched.map((t) => t.id)).toEqual(ledger.slice(1));
      expect(unmatched.every((t) => t.matched === false)).toBe(true);

      const page = await matchesPage(pool, c, { status: 'auto', limit: 10 });
      expect(page).toHaveLength(1);
      expect(page[0]!.items.map((i) => [i.side, i.transactionId])).toEqual([['ledger', ledger[0]], ['bank', bank[0]]]);
    }));

  it('runProgress: null for an unknown run; counts per phase', () =>
    withTestDb(async (pool) => {
      expect(await runProgress(pool, '999')).toBeNull();
      const c = await campaign(pool);
      const r = await pool.query(`INSERT INTO campaign_runs (campaign_id, status) VALUES ($1, 'running') RETURNING id`, [c]);
      const runId: string = r.rows[0].id;
      expect(await runProgress(pool, runId)).toEqual({ runId, status: 'running', phases: [] });
      await pool.query(
        `INSERT INTO jobs (run_id, campaign_id, kind, phase, status) VALUES
         ($1, $2, 'pass1', 1, 'done'), ($1, $2, 'pass1', 1, 'failed'), ($1, $2, 'pass1', 1, 'queued'), ($1, $2, 'finalize', 6, 'queued')`,
        [runId, c],
      );
      expect((await runProgress(pool, runId))!.phases).toEqual([
        { phase: 1, kind: 'pass1', done: 1, total: 3, failed: 1 },
        { phase: 6, kind: 'finalize', done: 0, total: 1, failed: 0 },
      ]);
    }));

  it('anomaliesPage: type filter, cursor, ids as strings', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      await pool.query(
        `INSERT INTO anomalies (campaign_id, type, transaction_ids) VALUES ($1, 'orphan_bank', '{7}'), ($1, 'date_gap', '{1,2}'), ($1, 'orphan_bank', '{8}')`,
        [c],
      );
      const all = await anomaliesPage(pool, c, { limit: 10 });
      expect(all.map((a) => a.type)).toEqual(['orphan_bank', 'date_gap', 'orphan_bank']);
      expect(all[1]!.transactionIds).toEqual(['1', '2']);
      const ob = await anomaliesPage(pool, c, { type: 'orphan_bank', cursor: all[0]!.id, limit: 10 });
      expect(ob.map((a) => a.transactionIds)).toEqual([['8']]);
    }));
});
