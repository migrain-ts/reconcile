import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Pool, PoolClient } from 'pg';
import { from as copyFrom } from 'pg-copy-streams';
import type { Side } from '@reconcile/core';
import { normalizeRow } from './normalizeRow.js';
import { parseRecords } from './parse.js';
import type { SourceProfile } from './profile.js';

export class DuplicateImportError extends Error {
  constructor(message = 'this file was already imported for this campaign and side') {
    super(message);
    this.name = 'DuplicateImportError';
  }
}

export class ConcurrentImportError extends Error {
  constructor(message = 'import was modified by another run') {
    super(message);
    this.name = 'ConcurrentImportError';
  }
}

export class ImportFileChangedError extends Error {
  constructor(message = 'file changed since the import started; cannot resume') {
    super(message);
    this.name = 'ImportFileChangedError';
  }
}

export interface ImportOptions {
  importId: string;
  filePath: string;
  profile: SourceProfile;
  batchSize: number;
  /**
   * Called after each batch commit with the number of batches committed by this call and the
   * transactions that batch inserted (test hook; the worker counts reconcile_import_rows_total).
   */
  onBatchCommitted?: (batches: number, rows: number) => void | Promise<void>;
}

export interface ImportResult {
  inserted: number;
  errors: number;
  skippedAlreadyCommitted: number;
}

/** sha256 of the file, streamed. */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface ImportRowInput {
  campaignId: string;
  side: Side;
  sha256: string;
  filePath: string;
  sourceProfileId: string | null;
  /** Client file name, metadata only (apps/api uploads). */
  originalName?: string | null;
}

/**
 * Inserts the `imports` row for a file whose sha256 is already known (the API hashes while it
 * streams the upload). The UNIQUE (campaign_id, side, sha256) violation -> DuplicateImportError.
 * Inside a transaction, the violation aborts it: the caller rolls back.
 */
export async function registerImportRow(db: Pool | PoolClient, r: ImportRowInput): Promise<{ importId: string }> {
  try {
    const { rows } = await db.query(
      `INSERT INTO imports (campaign_id, side, sha256, file_path, source_profile_id, original_name)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [r.campaignId, r.side, r.sha256, r.filePath, r.sourceProfileId, r.originalName ?? null],
    );
    return { importId: rows[0].id as string };
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new DuplicateImportError();
    throw e;
  }
}

export async function registerImport(
  pool: Pool,
  opts: { campaignId: string; side: Side; filePath: string; sourceProfileId: string | null },
): Promise<{ importId: string }> {
  return registerImportRow(pool, { ...opts, sha256: await sha256File(opts.filePath) });
}

/** COPY text-format escaping: backslash, tab, newline, carriage return; NUL is not storable and is dropped. */
function esc(v: string | null): string {
  if (v === null) return '\\N';
  return v.replace(/\0/g, '').replace(/[\\\t\n\r]/g, (c) => (c === '\\' ? '\\\\' : c === '\t' ? '\\t' : c === '\n' ? '\\n' : '\\r'));
}

const RAW_MAX = 2000;

/** Truncates without leaving a lone high surrogate at the end. */
function clip(s: string): string {
  if (s.length <= RAW_MAX) return s;
  const cut = s.charCodeAt(RAW_MAX - 1);
  return s.slice(0, cut >= 0xd800 && cut <= 0xdbff ? RAW_MAX - 1 : RAW_MAX);
}

export async function importFile(pool: Pool, opts: ImportOptions): Promise<ImportResult> {
  const { importId, filePath, profile, batchSize } = opts;
  const { rows } = await pool.query(
    'SELECT campaign_id, side, rows_committed, status, sha256 FROM imports WHERE id = $1',
    [importId],
  );
  if (!rows[0]) throw new Error(`import ${importId} not found`);
  if (rows[0].status === 'done') return { inserted: 0, errors: 0, skippedAlreadyCommitted: 0 };
  const { campaign_id: campaignId, side } = rows[0] as { campaign_id: string; side: Side };
  const alreadyCommitted = Number(rows[0].rows_committed);
  if (alreadyCommitted > 0 && (await sha256File(filePath)) !== rows[0].sha256) throw new ImportFileChangedError();
  await pool.query(`UPDATE imports SET status = 'running' WHERE id = $1 AND status <> 'done'`, [importId]);
  let expected = alreadyCommitted; // rows_committed value this run expects to find in the DB

  const result: ImportResult = { inserted: 0, errors: 0, skippedAlreadyCommitted: 0 };
  let copyLines: string[] = [];
  let errLines: { line: number; message: string; raw: string | null }[] = [];
  let consumed = 0; // records in the current batch
  let lastRow = 0;
  let batches = 0;

  const flush = async (): Promise<void> => {
    if (consumed === 0) return;
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const cur = await client.query('SELECT rows_committed FROM imports WHERE id = $1 FOR UPDATE', [importId]);
      if (Number(cur.rows[0]?.rows_committed) !== expected) throw new ConcurrentImportError();
      if (copyLines.length > 0) {
        const sink = client.query(
          copyFrom(
            `COPY transactions (campaign_id, import_id, side, external_id, amount_minor, currency, booked_on,
               reference_norm, counterparty_norm, label_norm, dedup_key, bucket) FROM STDIN`,
          ),
        );
        await pipeline(Readable.from([copyLines.join('')]), sink);
      }
      if (errLines.length > 0) {
        await client.query(
          `INSERT INTO import_errors (import_id, line_no, message, raw)
           SELECT $1, * FROM unnest($2::bigint[], $3::text[], $4::text[])`,
          [
            importId,
            errLines.map((e) => e.line),
            errLines.map((e) => e.message.replace(/\0/g, '')),
            errLines.map((e) => (e.raw === null ? null : e.raw.replace(/\0/g, ''))),
          ],
        );
      }
      await client.query('UPDATE imports SET rows_committed = $2 WHERE id = $1', [importId, lastRow]);
      await client.query('COMMIT');
      expected = lastRow;
    } catch (e) {
      const rollbackFailed = await client.query('ROLLBACK').then(() => false, () => true);
      // Discard the connection unless the failure was a clean, rolled-back logical conflict.
      broken = rollbackFailed || !(e instanceof ConcurrentImportError) ? (e as Error) : undefined;
      throw e;
    } finally {
      client.release(broken);
    }
    const rows = copyLines.length;
    result.inserted += rows;
    result.errors += errLines.length;
    copyLines = [];
    errLines = [];
    consumed = 0;
    batches++;
    await opts.onBatchCommitted?.(batches, rows);
  };

  for await (const row of parseRecords(createReadStream(filePath), profile)) {
    if (row.rowNumber <= alreadyCommitted) {
      result.skippedAlreadyCommitted++;
      continue;
    }
    if ('error' in row) {
      errLines.push({ line: row.rowNumber, message: row.error, raw: row.raw ?? null });
    } else {
      const n = normalizeRow(row.record, profile, side);
      if (n.ok) {
        const t = n.tx;
        copyLines.push(
          [
            campaignId,
            importId,
            side,
            esc(t.externalId),
            t.amountMinor.toString(),
            esc(t.currency),
            t.bookedOn,
            esc(t.referenceNorm),
            esc(t.counterpartyNorm),
            esc(t.labelNorm),
            esc(t.dedupKey),
            String(t.bucket),
          ].join('\t') + '\n',
        );
      } else {
        errLines.push({ line: row.rowNumber, message: n.error, raw: clip(JSON.stringify(row.record)) });
      }
    }
    consumed++;
    lastRow = row.rowNumber;
    if (consumed >= batchSize) await flush();
  }
  await flush();
  return result;
}
