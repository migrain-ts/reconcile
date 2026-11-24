import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';
import { withTestDb } from './testing.js';

async function seedCampaign(pool: Pool): Promise<string> {
  const r = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  return r.rows[0].id;
}

describe('schema', () => {
  it('applies migrations twice without error', () =>
    withTestDb(async (pool) => {
      await runMigrations(pool);
      await runMigrations(pool);
      const r = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
      expect(r.rows[0].n).toBeGreaterThan(0);
    }));

  it('creates jobs, run_stats and the other tables', () =>
    withTestDb(async (pool) => {
      const r = await pool.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN ('jobs','run_stats','rule_sets','anomalies','import_errors')`,
      );
      expect(r.rowCount).toBe(5);
    }));

  it('rejects two active match_items on the same transaction', () =>
    withTestDb(async (pool) => {
      const c = await seedCampaign(pool);
      const t = await pool.query(
        `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
         VALUES ($1,'ledger',100,'EUR','2026-01-01',1) RETURNING id`,
        [c],
      );
      const tid = t.rows[0].id;
      const newMatch = async () =>
        (
          await pool.query(
            `INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1,1,1,'auto','one_to_one') RETURNING id`,
            [c],
          )
        ).rows[0].id;
      const ins = (mid: string, active: boolean) =>
        pool.query(
          `INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active) VALUES ($1,$2,$3,'ledger',$4)`,
          [mid, tid, c, active],
        );
      await ins(await newMatch(), true);
      await ins(await newMatch(), false); // inactive duplicates are allowed
      await expect(ins(await newMatch(), true)).rejects.toMatchObject({ code: '23505' });
    }));

  it('rejects duplicate imports (campaign_id, side, sha256)', () =>
    withTestDb(async (pool) => {
      const c = await seedCampaign(pool);
      const ins = () =>
        pool.query(`INSERT INTO imports (campaign_id, side, sha256) VALUES ($1,'bank','abc')`, [c]);
      await ins();
      await expect(ins()).rejects.toMatchObject({ code: '23505' });
    }));
});
