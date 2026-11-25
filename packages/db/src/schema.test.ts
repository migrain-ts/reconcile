import { readdirSync } from 'node:fs';
import pg from 'pg';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from './migrate.js';
import { withTestDb } from './testing.js';

async function seedCampaign(pool: Pool): Promise<string> {
  const r = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  return r.rows[0].id;
}

describe('schema', () => {
  it('applies migrations twice without error', () =>
    withTestDb(async (pool) => {
      const count = async () =>
        (await pool.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n as number;
      const before = await count();
      await runMigrations(pool);
      expect(before).toBeGreaterThan(0);
      expect(await count()).toBe(before);
    }));

  it('handles concurrent runMigrations on a fresh database', async () => {
    const url = process.env.RECONCILE_TEST_PG_URL!;
    const name = `t_conc_${Date.now()}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(url);
    u.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: u.toString() });
    try {
      await Promise.all([runMigrations(pool), runMigrations(pool)]);
      const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).length;
      const r = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
      expect(r.rows[0].n).toBe(files);
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    }
  });

  it('import_errors is keyset-indexed on (import_id, id) for GET /imports/:id/errors (007)', () =>
    withTestDb(async (pool) => {
      const r = await pool.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'import_errors' AND indexname <> 'import_errors_pkey'`);
      expect(r.rows).toEqual([
        { indexname: 'import_errors_import_id_idx', indexdef: expect.stringMatching(/\(import_id, id\)$/) },
      ]);
    }));

  it('anomalies (campaign_id, status) is keyset-indexed with id for the review queue ?status=open (008)', () =>
    withTestDb(async (pool) => {
      const r = await pool.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'anomalies' AND indexname = 'anomalies_campaign_status_idx'`);
      expect(r.rows).toEqual([{ indexdef: expect.stringMatching(/\(campaign_id, status, id\)$/) }]);
      // No other index left on exactly (campaign_id, status).
      const old = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'anomalies' AND indexdef ~ '\\(campaign_id, status\\)$'`);
      expect(old.rows).toEqual([]);
    }));

  it('rejects an invalid CHECK value (23514)', () =>
    withTestDb(async (pool) => {
      await expect(
        pool.query(`INSERT INTO campaigns (name, status) VALUES ('c','bogus')`),
      ).rejects.toMatchObject({ code: '23514' });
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
