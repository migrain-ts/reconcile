import { ConcurrentImportError, importFile, sourceProfileSchema } from '@reconcile/ingest';
import type { Handler } from '../runtime.js';

/**
 * Job params `{ importId }`. Re-running after a crash is the resume path: importFile skips
 * what `imports.rows_committed` already covers. A 'done' import is a no-op. The source profile
 * is stored whole in `source_profiles.mapping`.
 */
export const importHandler: Handler = async ({ pool, logger, metrics }, job) => {
  const { importId } = job.params as { importId: string };
  const { rows } = await pool.query(
    `SELECT i.status, i.file_path, p.mapping
     FROM imports i LEFT JOIN source_profiles p ON p.id = i.source_profile_id
     WHERE i.id = $1`,
    [importId],
  );
  if (!rows[0]) throw new Error(`import ${importId} not found`);
  if (rows[0].status === 'done') return;
  try {
    if (!rows[0].mapping) throw new Error(`import ${importId} has no source profile`);
    const profile = sourceProfileSchema.parse(rows[0].mapping);
    const batchSize = Number(process.env.IMPORT_BATCH_SIZE) || 20_000;
    const result = await importFile(pool, {
      importId,
      filePath: rows[0].file_path,
      profile,
      batchSize,
      onBatchCommitted: (_batches, n) => metrics?.importRows.inc(n),
    });
    await pool.query(`UPDATE imports SET status = 'done' WHERE id = $1`, [importId]);
    logger.info({ importId, ...result }, 'import done');
  } catch (e) {
    if (e instanceof ConcurrentImportError) {
      // Another run owns this import (if it dies, lease expiry re-queues the job): leave status alone.
      logger.warn({ importId, err: e.message }, 'import advanced by another run; stopping');
      return;
    }
    await pool
      .query(`UPDATE imports SET status = 'failed' WHERE id = $1 AND status <> 'done'`, [importId])
      .catch((err) => logger.error({ importId, err: String(err) }, 'could not mark import failed'));
    throw e;
  }
};
