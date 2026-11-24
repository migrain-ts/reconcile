import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Pool } from 'pg';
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

export interface ImportOptions {
  importId: string;
  filePath: string;
  profile: SourceProfile;
  batchSize: number;
  /** Test hook, called after each batch commit with the number of batches committed by this call. */
  onBatchCommitted?: (batches: number) => void | Promise<void>;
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

export async function registerImport(
  pool: Pool,
  opts: { campaignId: string; side: Side; filePath: string; sourceProfileId: string | null },
): Promise<{ importId: string }> {
  const sha = await sha256File(opts.filePath);
  try {
    const { rows } = await pool.query(
      `INSERT INTO imports (campaign_id, side, sha256, file_path, source_profile_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [opts.campaignId, opts.side, sha, opts.filePath, opts.sourceProfileId],
    );
    return { importId: rows[0].id as string };
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new DuplicateImportError();
    throw e;
  }
}

/** COPY text-format escaping: backslash, tab, newline, carriage return; NUL is not storable and is dropped. */
function esc(v: string | null): string {
  if (v === null) return '\\N';
  return v.replace(/\0/g, '').replace(/[\\\t\n\r]/g, (c) => (c === '\\' ? '\\\\' : c === '\t' ? '\\t' : c === '\n' ? '\\n' : '\\r'));
}

const RAW_MAX = 2000;

export async function importFile(pool: Pool, opts: ImportOptions): Promise<ImportResult> {
  const { importId, filePath, profile, batchSize } = opts;
  const { rows } = await pool.query(
    `UPDATE imports SET status = 'running' WHERE id = $1
     RETURNING campaign_id, side, rows_committed`,
    [importId],
  );
  if (!rows[0]) throw new Error(`import ${importId} not found`);
  const { campaign_id: campaignId, side } = rows[0] as { campaign_id: string; side: Side };
  const alreadyCommitted = Number(rows[0].rows_committed);

  const result: ImportResult = { inserted: 0, errors: 0, skippedAlreadyCommitted: 0 };
  let copyLines: string[] = [];
  let errLines: { line: number; message: string; raw: string | null }[] = [];
  let consumed = 0; // records in the current batch
  let lastRow = 0;
  let batches = 0;

  const flush = async (): Promise<void> => {
    if (consumed === 0) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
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
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    result.inserted += copyLines.length;
    result.errors += errLines.length;
    copyLines = [];
    errLines = [];
    consumed = 0;
    batches++;
    await opts.onBatchCommitted?.(batches);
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
        errLines.push({ line: row.rowNumber, message: n.error, raw: JSON.stringify(row.record).slice(0, RAW_MAX) });
      }
    }
    consumed++;
    lastRow = row.rowNumber;
    if (consumed >= batchSize) await flush();
  }
  await flush();
  return result;
}
