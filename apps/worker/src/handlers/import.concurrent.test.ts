import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { withTestDb } from '@reconcile/db/testing';

// Wraps importFile so the first call's first batch commit can stall (simulates a lost lease).
const stall: { hook?: () => Promise<void> } = {};
vi.mock('@reconcile/ingest', async (orig) => {
  const m = await orig<typeof import('@reconcile/ingest')>();
  return {
    ...m,
    importFile: (pool: never, o: Parameters<typeof m.importFile>[1]) => {
      const hook = stall.hook;
      stall.hook = undefined;
      return m.importFile(pool, hook ? { ...o, onBatchCommitted: hook } : o);
    },
  };
});

import { presets, registerImport } from '@reconcile/ingest';
import { handlers } from './index.js';

afterEach(() => {
  delete process.env.IMPORT_BATCH_SIZE;
});

/** Run A stalls after its first batch, run B completes the import, then A wakes and runs `after`. */
async function scenario(after: () => Promise<void>): Promise<{ outcome: unknown; status: string; warned: number }> {
  process.env.IMPORT_BATCH_SIZE = '1';
  let result!: { outcome: unknown; status: string; warned: number };
  await withTestDb(async (pool) => {
    const dir = await mkdtemp(join(tmpdir(), 'import-conc-'));
    try {
      const file = join(dir, 'f.csv');
      await writeFile(
        file,
        'id,amount,currency,date,reference,counterparty,label\nA1,1.00,EUR,01/02/2025,r,c,l\nA2,2.00,EUR,01/02/2025,r,c,l\nA3,3.00,EUR,01/02/2025,r,c,l\n',
      );
      const sp = await pool.query(`INSERT INTO source_profiles (name, mapping) VALUES ('p', $1) RETURNING id`, [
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
      let warned = 0;
      const ctx = { pool, workerId: 'w', logger: { info() {}, warn: () => void warned++, error() {} } };

      let reached!: () => void;
      const atHook = new Promise<void>((r) => (reached = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      stall.hook = async () => {
        reached();
        await gate;
        await after();
      };
      const a = handlers.import!(ctx, job).then(() => null, (e: unknown) => e);
      await atHook;
      await handlers.import!(ctx, job); // run B finishes the import
      expect((await pool.query('SELECT status FROM imports WHERE id=$1', [importId])).rows[0].status).toBe('done');
      release();
      const outcome = await a;
      const st = await pool.query('SELECT status FROM imports WHERE id=$1', [importId]);
      result = { outcome, status: st.rows[0].status, warned };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return result;
}

it('stale run hitting ConcurrentImportError warns, returns normally and leaves status done', async () => {
  const r = await scenario(async () => {});
  expect(r.outcome).toBeNull();
  expect(r.status).toBe('done');
  expect(r.warned).toBe(1);
});

it('a genuine failure after done cannot flip status back to failed', async () => {
  const r = await scenario(async () => {
    throw new Error('boom');
  });
  expect(r.outcome).toBeInstanceOf(Error);
  expect(r.status).toBe('done');
});
