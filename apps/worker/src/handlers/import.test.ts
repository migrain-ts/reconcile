import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Pool } from 'pg';
import { withTestDb } from '@reconcile/db/testing';
import { presets, registerImport } from '@reconcile/ingest';
import { handlers } from './index.js';

it('import job: loads import + profile, imports rows, sets status done; re-run is idempotent', () =>
  withTestDb(async (pool) => {
    const dir = await mkdtemp(join(tmpdir(), 'import-handler-'));
    try {
      const file = join(dir, 'f.csv');
      await writeFile(
        file,
        'id,amount,currency,date,reference,counterparty,label\nA1,10.50,EUR,01/02/2025,r,c,l\nA2,oops,EUR,01/02/2025,r,c,l\nA3,3.00,EUR,01/03/2025,r,c,l\n',
      );
      const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ('us', $1) RETURNING id`, [
        JSON.stringify(presets.csvUs),
      ]);
      const camp = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
      const { importId } = await registerImport(pool, {
        campaignId: camp.rows[0].id,
        side: 'bank',
        filePath: file,
        sourceProfileId: sp.rows[0].id,
      });
      const job = { id: '1', runId: null, campaignId: camp.rows[0].id, kind: 'import' as const, phase: 0, params: { importId }, attempts: 1 };
      const ctx = { pool, workerId: 'w', logger: { info() {}, warn() {}, error() {} } };

      await handlers.import!(ctx, job);
      await handlers.import!(ctx, job);

      const imp = await pool.query('SELECT status, rows_committed FROM imports WHERE id=$1', [importId]);
      expect(imp.rows[0]).toEqual({ status: 'done', rows_committed: '3' });
      const n = await pool.query('SELECT count(*)::int AS n FROM transactions WHERE import_id=$1', [importId]);
      expect(n.rows[0].n).toBe(2);
      const e = await pool.query('SELECT count(*)::int AS n FROM import_errors WHERE import_id=$1', [importId]);
      expect(e.rows[0].n).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

async function seed(pool: Pool, file: string, mapping: unknown) {
  const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ($2, $1) RETURNING id`, [
    JSON.stringify(mapping),
    `p${Math.random()}`,
  ]);
  const camp = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  const { importId } = await registerImport(pool, {
    campaignId: camp.rows[0].id,
    side: 'bank',
    filePath: file,
    sourceProfileId: sp.rows[0].id,
  });
  const job = { id: '1', runId: null, campaignId: camp.rows[0].id, kind: 'import' as const, phase: 0, params: { importId }, attempts: 1 };
  const ctx = { pool, workerId: 'w', logger: { info() {}, warn() {}, error() {} } };
  return { importId, job, ctx };
}

it('failure paths set status failed and rethrow; done imports are skipped', () =>
  withTestDb(async (pool) => {
    const dir = await mkdtemp(join(tmpdir(), 'import-handler-'));
    try {
      const file = join(dir, 'f.csv');
      await writeFile(file, 'id,amount,currency,date,reference,counterparty,label\nA1,1.00,EUR,01/02/2025,r,c,l\n');
      const bad = await seed(pool, file, { nope: true });
      await expect(handlers.import!(bad.ctx, bad.job)).rejects.toThrow();
      expect((await pool.query('SELECT status FROM imports WHERE id=$1', [bad.importId])).rows[0].status).toBe('failed');

      await writeFile(join(dir, 'g.csv'), 'x\n');
      const missing = await seed(pool, join(dir, 'g.csv'), presets.csvUs);
      await rm(join(dir, 'g.csv'));
      await expect(handlers.import!(missing.ctx, missing.job)).rejects.toThrow();
      expect((await pool.query('SELECT status FROM imports WHERE id=$1', [missing.importId])).rows[0].status).toBe('failed');

      await writeFile(join(dir, 'h.csv'), 'id,amount,currency,date,reference,counterparty,label\nB1,1.00,EUR,01/02/2025,r,c,l\n');
      const ok = await seed(pool, join(dir, 'h.csv'), presets.csvUs);
      await handlers.import!(ok.ctx, ok.job);
      await pool.query('UPDATE imports SET rows_committed = 0 WHERE id=$1', [ok.importId]); // would duplicate if re-run
      await handlers.import!(ok.ctx, ok.job);
      const st = await pool.query('SELECT status FROM imports WHERE id=$1', [ok.importId]);
      expect(st.rows[0].status).toBe('done');
      expect((await pool.query('SELECT count(*)::int AS n FROM transactions WHERE import_id=$1', [ok.importId])).rows[0].n).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));
