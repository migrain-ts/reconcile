import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
