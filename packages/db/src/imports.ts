import { access } from 'node:fs/promises';
import type { PoolClient, Pool } from 'pg';
import { inTx } from './campaigns.js';
import { enqueue } from './jobs.js';
import { NotFoundError } from './review.js';

export type ImportStateCode = 'IMPORT_NOT_FAILED' | 'CAMPAIGN_RUNNING' | 'FILE_MISSING' | 'IMPORT_MATCHED';

/** An import action not allowed in the current state (retry/delete of a non-failed import...). */
export class ImportStateError extends Error {
  constructor(
    readonly code: ImportStateCode,
    message: string,
  ) {
    super(message);
    this.name = 'ImportStateError';
  }
}

interface LockedImport {
  campaign_id: string;
  side: string;
  status: string;
  file_path: string | null;
}

/** Locks the campaign then the import (same order as startRun / the upload transaction). */
async function lockFailedImport(c: PoolClient, importId: string): Promise<LockedImport> {
  const owner = await c.query('SELECT campaign_id FROM imports WHERE id = $1', [importId]);
  if (!owner.rows[0]) throw new NotFoundError('import', importId);
  const camp = await c.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [owner.rows[0].campaign_id]);
  const imp = await c.query('SELECT campaign_id, side, status, file_path FROM imports WHERE id = $1 FOR UPDATE', [importId]);
  if (!imp.rows[0]) throw new NotFoundError('import', importId);
  if (imp.rows[0].status !== 'failed') {
    throw new ImportStateError('IMPORT_NOT_FAILED', `import ${importId} is ${imp.rows[0].status}, not failed`);
  }
  if (camp.rows[0].status === 'running') {
    throw new ImportStateError('CAMPAIGN_RUNNING', `campaign ${imp.rows[0].campaign_id} is running`);
  }
  return imp.rows[0];
}

/**
 * failed -> pending + a new `import` job. The handler resumes after `rows_committed` (the file's
 * sha256 is re-checked by importFile). The stored file must still exist (FILE_MISSING otherwise).
 */
export async function retryImport(pool: Pool, importId: string): Promise<void> {
  await inTx(pool, async (c) => {
    const imp = await lockFailedImport(c, importId);
    const present = imp.file_path ? await access(imp.file_path).then(() => true, () => false) : false;
    if (!present) throw new ImportStateError('FILE_MISSING', `the stored file of import ${importId} no longer exists`);
    await c.query(`UPDATE imports SET status = 'pending' WHERE id = $1`, [importId]);
    await enqueue(c, [{ runId: null, campaignId: imp.campaign_id, kind: 'import', phase: 0, params: { importId } }]);
  });
}

/**
 * Deletes a failed import, its committed transactions and its import_errors in ONE transaction,
 * freeing its (campaign, side, sha256) for a corrected file. Refused (IMPORT_MATCHED) if any of its
 * transactions is in an active match_item (cannot happen: a failed import blocks runs; defensive).
 * Returns the stored file path; the caller removes the file after the commit.
 * transactions has no import_id index: the rows are found in the (campaign_id, side, id) range.
 */
export async function deleteImport(pool: Pool, importId: string): Promise<{ filePath: string | null }> {
  return inTx(pool, async (c) => {
    const imp = await lockFailedImport(c, importId);
    const args = [imp.campaign_id, imp.side, importId];
    const matched = await c.query(
      `SELECT 1 FROM transactions t
       WHERE t.campaign_id = $1 AND t.side = $2 AND t.import_id = $3
         AND EXISTS (SELECT 1 FROM match_items mi WHERE mi.transaction_id = t.id AND mi.active) LIMIT 1`,
      args,
    );
    if (matched.rowCount) throw new ImportStateError('IMPORT_MATCHED', `import ${importId} has matched transactions`);
    await c.query('DELETE FROM transactions WHERE campaign_id = $1 AND side = $2 AND import_id = $3', args);
    await c.query('DELETE FROM import_errors WHERE import_id = $1', [importId]);
    await c.query('DELETE FROM imports WHERE id = $1', [importId]);
    return { filePath: imp.file_path };
  });
}
