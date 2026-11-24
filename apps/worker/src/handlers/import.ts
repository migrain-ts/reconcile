import { importFile, sourceProfileSchema } from '@reconcile/ingest';
import type { Handler } from '../runtime.js';

/**
 * Job params `{ importId }`. Re-running after a crash is the resume path: importFile skips
 * what `imports.rows_committed` already covers. The source profile is stored whole in `source_profiles.mapping`.
 */
export const importHandler: Handler = async ({ pool, logger }, job) => {
  const { importId } = job.params as { importId: string };
  const { rows } = await pool.query(
    `SELECT i.file_path, p.mapping
     FROM imports i JOIN source_profiles p ON p.id = i.source_profile_id
     WHERE i.id = $1`,
    [importId],
  );
  if (!rows[0]) throw new Error(`import ${importId} not found or has no source profile`);
  try {
    const profile = sourceProfileSchema.parse(rows[0].mapping);
    const batchSize = Number(process.env.IMPORT_BATCH_SIZE) || 20_000;
    const result = await importFile(pool, { importId, filePath: rows[0].file_path, profile, batchSize });
    await pool.query(`UPDATE imports SET status = 'done' WHERE id = $1`, [importId]);
    logger.info({ importId, ...result }, 'import done');
  } catch (e) {
    await pool.query(`UPDATE imports SET status = 'failed' WHERE id = $1`, [importId]);
    throw e;
  }
};
