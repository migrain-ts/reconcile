import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { withTestDb } from '@reconcile/db/testing';
import { ConcurrentImportError, DuplicateImportError, ImportFileChangedError, importFile, registerImport } from './importFile.js';
import { presets } from './presets.js';

const profile = presets.csvUs;
const HEADER = 'id,amount,currency,date,reference,counterparty,label';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'import-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes `n` lines through a stream (never builds the file in memory); every `badEvery`-th line has a bad amount. */
async function writeCsv(name: string, n: number, badEvery = 0): Promise<string> {
  const path = join(dir, name);
  const out = createWriteStream(path);
  out.write(HEADER + '\n');
  for (let i = 1; i <= n; i++) {
    const bad = badEvery > 0 && i % badEvery === 0;
    const line = `T${i},${bad ? 'abc' : (i % 997) + '.25'},EUR,01/${String((i % 28) + 1).padStart(2, '0')}/2025,REF${i},Shop ${i % 50},payment ${i}\n`;
    if (!out.write(line)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
  return path;
}

async function setup(pool: Pool, filePath: string, side: 'ledger' | 'bank' = 'ledger'): Promise<string> {
  const { rows } = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
  const { importId } = await registerImport(pool, {
    campaignId: rows[0].id,
    side,
    filePath,
    sourceProfileId: null,
  });
  return importId;
}

async function checksum(pool: Pool, importId: string): Promise<{ n: number; md5: string }> {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n,
            md5(string_agg(dedup_key || '|' || amount_minor || '|' || booked_on, ',' ORDER BY external_id, dedup_key)) AS md5
     FROM transactions WHERE import_id = $1`,
    [importId],
  );
  return rows[0];
}

describe('importFile', () => {
  it('imports good rows and records bad ones in import_errors', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('a.csv', 10_000, 200);
      const importId = await setup(pool, file);
      const r = await importFile(pool, { importId, filePath: file, profile, batchSize: 1000 });
      expect(r).toEqual({ inserted: 9950, errors: 50, skippedAlreadyCommitted: 0 });
      const errs = await pool.query('SELECT line_no, message, raw FROM import_errors WHERE import_id=$1 ORDER BY line_no', [
        importId,
      ]);
      expect(errs.rowCount).toBe(50);
      expect(errs.rows[0].line_no).toBe('200');
      expect(errs.rows[0].message).toContain('invalid amount');
      expect(errs.rows[0].raw).toContain('abc');
      const imp = await pool.query('SELECT status, rows_committed FROM imports WHERE id=$1', [importId]);
      expect(imp.rows[0]).toEqual({ status: 'running', rows_committed: '10000' });
      const t = await pool.query('SELECT side, raw FROM transactions WHERE import_id=$1 LIMIT 1', [importId]);
      expect(t.rows[0]).toEqual({ side: 'ledger', raw: null });
    }));

  it('resumes after a crash with the same final content as an uninterrupted run', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('b.csv', 10_000, 200);
      const clean = await setup(pool, file, 'ledger');
      await importFile(pool, { importId: clean, filePath: file, profile, batchSize: 1000 });

      const crashed = await setup(pool, file, 'ledger');
      let batches = 0;
      await expect(
        importFile(pool, {
          importId: crashed,
          filePath: file,
          profile,
          batchSize: 1000,
          onBatchCommitted: () => {
            if (++batches === 3) throw new Error('crash');
          },
        }),
      ).rejects.toThrow('crash');
      const mid = await pool.query('SELECT rows_committed FROM imports WHERE id=$1', [crashed]);
      expect(mid.rows[0].rows_committed).toBe('3000');

      const r = await importFile(pool, { importId: crashed, filePath: file, profile, batchSize: 1000 });
      expect(r.skippedAlreadyCommitted).toBe(3000);
      expect(r.inserted + r.errors).toBe(7000);

      const a = await checksum(pool, clean);
      const b = await checksum(pool, crashed);
      expect(b.n).toBe(9950);
      expect(b).toEqual(a);
      const dup = await pool.query(
        'SELECT count(*)::int AS n FROM (SELECT external_id FROM transactions WHERE import_id=$1 GROUP BY 1 HAVING count(*)>1) d',
        [crashed],
      );
      expect(dup.rows[0].n).toBe(0);
      const errs = await pool.query('SELECT count(*)::int AS n FROM import_errors WHERE import_id=$1', [crashed]);
      expect(errs.rows[0].n).toBe(50);
    }));

  it('rejects the same file twice for a campaign+side, accepts another side', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('c.csv', 10);
      const { rows } = await pool.query(`INSERT INTO campaigns (name) VALUES ('c') RETURNING id`);
      const o = { campaignId: rows[0].id as string, filePath: file, sourceProfileId: null };
      await registerImport(pool, { ...o, side: 'ledger' });
      await expect(registerImport(pool, { ...o, side: 'ledger' })).rejects.toBeInstanceOf(DuplicateImportError);
      await expect(registerImport(pool, { ...o, side: 'bank' })).resolves.toHaveProperty('importId');
    }));

  it('keeps tabs, quotes, backslashes, newlines and unicode intact through COPY', () =>
    withTestDb(async (pool) => {
      const labels = ['a\tb', 'say "hi"', 'back\\slash \\n \\N', 'line1\nline2', 'Привет 日本語 émoji 😀'];
      const lines = labels.map((l, i) => `X${i},1.00,EUR,01/02/2025,r,cp,"${l.replace(/"/g, '""')}"`);
      const file = join(dir, 'tricky.csv');
      await writeFile(file, HEADER + '\n' + lines.join('\n') + '\n');
      const importId = await setup(pool, file);
      // normalizeText alters labels, so map external_id to the label column to check raw text survival.
      const p = { ...profile, columns: { ...profile.columns, externalId: 'label' } };
      const r = await importFile(pool, { importId, filePath: file, profile: p, batchSize: 2 });
      expect(r.inserted).toBe(5);
      const { rows } = await pool.query('SELECT external_id FROM transactions WHERE import_id=$1 ORDER BY id', [importId]);
      expect(rows.map((x) => x.external_id)).toEqual(labels);
    }));

  it('two overlapping runs of one import: the stale one gets ConcurrentImportError, no duplicates', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('d.csv', 5000, 200);
      const clean = await setup(pool, file);
      await importFile(pool, { importId: clean, filePath: file, profile, batchSize: 1000 });
      const id = await setup(pool, file);
      let reached!: () => void;
      const atHook = new Promise<void>((r) => (reached = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let first = true;
      // A commits one batch then stalls (lost lease); B resumes and finishes; A wakes up stale.
      const a = importFile(pool, {
        importId: id,
        filePath: file,
        profile,
        batchSize: 1000,
        onBatchCommitted: async () => {
          if (!first) return;
          first = false;
          reached();
          await gate;
        },
      });
      const aOutcome = a.then(() => null, (e: unknown) => e);
      await atHook;
      const b = await importFile(pool, { importId: id, filePath: file, profile, batchSize: 1000 });
      expect(b.skippedAlreadyCommitted).toBe(1000);
      release();
      expect(await aOutcome).toBeInstanceOf(ConcurrentImportError);
      expect(await checksum(pool, id)).toEqual(await checksum(pool, clean));
    }));

  it('is a no-op on a done import', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('e.csv', 100);
      const id = await setup(pool, file);
      await importFile(pool, { importId: id, filePath: file, profile, batchSize: 50 });
      await pool.query(`UPDATE imports SET status='done' WHERE id=$1`, [id]);
      const r = await importFile(pool, { importId: id, filePath: file, profile, batchSize: 50 });
      expect(r).toEqual({ inserted: 0, errors: 0, skippedAlreadyCommitted: 0 });
      const s = await pool.query('SELECT status FROM imports WHERE id=$1', [id]);
      expect(s.rows[0].status).toBe('done');
      expect((await checksum(pool, id)).n).toBe(100);
    }));

  it('refuses to resume when the file changed, resumes when unchanged', () =>
    withTestDb(async (pool) => {
      const file = await writeCsv('f.csv', 3000);
      const id = await setup(pool, file);
      const crash = {
        importId: id,
        filePath: file,
        profile,
        batchSize: 1000,
        onBatchCommitted: () => {
          throw new Error('crash');
        },
      };
      await expect(importFile(pool, crash)).rejects.toThrow('crash');
      const { appendFile } = await import('node:fs/promises');
      await appendFile(file, 'Z1,1.00,EUR,01/02/2025,r,c,l\n');
      await expect(importFile(pool, { importId: id, filePath: file, profile, batchSize: 1000 })).rejects.toBeInstanceOf(
        ImportFileChangedError,
      );
      const file2 = await writeCsv('g.csv', 3000);
      const id2 = await setup(pool, file2);
      await expect(importFile(pool, { ...crash, importId: id2, filePath: file2 })).rejects.toThrow('crash');
      const r = await importFile(pool, { importId: id2, filePath: file2, profile, batchSize: 1000 });
      expect(r.skippedAlreadyCommitted).toBe(1000);
      expect((await checksum(pool, id2)).n).toBe(3000);
    }));

  it('stays under 150 MB RSS growth on a 500k-line file', async () => {
    await withTestDb(async (pool) => {
      const N = 500_000;
      const file = await writeCsv('big.csv', N);
      const importId = await setup(pool, file);
      global.gc?.();
      const before = process.memoryUsage().rss;
      let peak = before;
      const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
      const t0 = performance.now();
      const r = await importFile(pool, { importId, filePath: file, profile, batchSize: 20_000 });
      const secs = (performance.now() - t0) / 1000;
      clearInterval(timer);
      peak = Math.max(peak, process.memoryUsage().rss);
      console.log(
        `PERF import ${N} rows in ${secs.toFixed(1)}s = ${Math.round(N / secs)} rows/s, RSS delta ${((peak - before) / 1e6).toFixed(0)} MB`,
      );
      expect(r.inserted).toBe(N);
      expect(peak - before).toBeLessThan(150 * 1024 * 1024);
    });
  }, 180_000);
});
