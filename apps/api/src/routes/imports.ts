import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { deleteImport, enqueue, inTx, retryImport } from '@reconcile/db';
import { DuplicateImportError, registerImportRow } from '@reconcile/ingest';
import { z } from 'zod';
import { type Deps, HttpError, idParams, idString, notFound, page, pageQuery, requireCampaign, toPage } from '../http.js';

export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 ** 3; // 10 GiB

const importOut = z.object({
  id: z.string(),
  campaignId: z.string(),
  side: z.enum(['ledger', 'bank']),
  sha256: z.string(),
  status: z.string(),
  rowsCommitted: z.string(),
  sourceProfileId: z.string().nullable(),
  originalName: z.string().nullable(),
  createdAt: z.string(),
});

const importErrorOut = z.object({ id: z.string(), lineNo: z.string().nullable(), message: z.string(), raw: z.string().nullable() });

const COLS = 'id, campaign_id, side, sha256, status, rows_committed, source_profile_id, original_name, created_at';

const row = (r: Record<string, string | null> & { created_at: Date }) => ({
  id: r.id!,
  campaignId: r.campaign_id!,
  side: r.side as 'ledger' | 'bank',
  sha256: r.sha256!,
  status: r.status!,
  rowsCommitted: r.rows_committed!,
  sourceProfileId: r.source_profile_id,
  originalName: r.original_name,
  createdAt: r.created_at.toISOString(),
});

/** Hashes (sha256) and counts the bytes flowing through. */
function hashing() {
  const hash = createHash('sha256');
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  return { t, digest: () => hash.digest('hex') };
}

export const importsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool, uploadDir, maxUploadBytes }) => {
  const max = maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

  app.post(
    '/campaigns/:id/imports',
    {
      schema: {
        tags: ['imports'],
        description:
          'multipart/form-data with one `file` part, streamed to disk (sha256 computed on the fly). Creates the import and enqueues its `import` job.',
        consumes: ['multipart/form-data'],
        params: idParams,
        querystring: z.object({ side: z.enum(['ledger', 'bank']), profileId: idString }),
        response: { 201: importOut },
      },
    },
    async (req, reply) => {
      const campaignId = req.params.id;
      const { side, profileId } = req.query;
      const { status } = await requireCampaign(pool, campaignId);
      if (status !== 'draft' && status !== 'ready') {
        throw new HttpError(409, 'conflict', `campaign ${campaignId} is ${status}: imports are accepted only while draft or ready`);
      }
      const p = await pool.query('SELECT 1 FROM source_profiles WHERE id = $1', [profileId]);
      if (!p.rows[0]) throw new HttpError(400, 'bad_request', `unknown profileId ${profileId}`);

      const part = await req.file({ limits: { fileSize: max, files: 1 } });
      if (!part) throw new HttpError(400, 'bad_request', 'a multipart file part is required');
      // Server-generated name: the client filename is metadata only, never part of a path.
      await mkdir(uploadDir, { recursive: true });
      const filePath = join(uploadDir, `${randomUUID()}.upload`);
      const h = hashing();
      try {
        await pipeline(part.file, h.t, createWriteStream(filePath, { flags: 'wx' }));
        if (part.file.truncated) throw new HttpError(413, 'payload_too_large', `file exceeds ${max} bytes`);
      } catch (e) {
        await rm(filePath, { force: true });
        throw e;
      }
      const sha = h.digest();

      try {
        const created = await inTx(pool, async (c) => {
          // Lock the campaign: serializes with startRun, so no import is added under a starting run.
          const cur = await c.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [campaignId]);
          if (cur.rows[0].status !== 'draft' && cur.rows[0].status !== 'ready') {
            throw new HttpError(409, 'conflict', `campaign ${campaignId} is ${cur.rows[0].status}`);
          }
          const { importId } = await registerImportRow(c, {
            campaignId,
            side,
            sha256: sha,
            filePath,
            sourceProfileId: profileId,
            originalName: part.filename || null,
          });
          await enqueue(c, [{ runId: null, campaignId, kind: 'import', phase: 0, params: { importId } }]);
          return (await c.query(`SELECT ${COLS} FROM imports WHERE id = $1`, [importId])).rows[0];
        });
        return reply.code(201).send(row(created));
      } catch (e) {
        await rm(filePath, { force: true });
        if (e instanceof DuplicateImportError) {
          const ex = await pool.query('SELECT id FROM imports WHERE campaign_id = $1 AND side = $2 AND sha256 = $3', [
            campaignId,
            side,
            sha,
          ]);
          throw new HttpError(409, 'duplicate_import', 'this file was already imported for this campaign and side', {
            importId: ex.rows[0]?.id ?? null,
          });
        }
        throw e;
      }
    },
  );

  app.get(
    '/campaigns/:id/imports',
    { schema: { tags: ['imports'], params: idParams, querystring: pageQuery, response: { 200: page(importOut) } } },
    async (req) => {
      await requireCampaign(pool, req.params.id);
      const { cursor, limit } = req.query;
      const { rows } = await pool.query(
        `SELECT ${COLS} FROM imports WHERE campaign_id = $1 AND ($2::bigint IS NULL OR id > $2) ORDER BY id LIMIT $3`,
        [req.params.id, cursor ?? null, limit + 1],
      );
      return toPage(rows.map(row), limit);
    },
  );

  app.get(
    '/imports/:id/errors',
    {
      schema: {
        tags: ['imports'],
        description: 'Rejected lines of an import (line number, reason, raw line), in id order (index import_errors_import_id_idx). Kept for done imports too.',
        params: idParams,
        querystring: pageQuery,
        response: { 200: page(importErrorOut) },
      },
    },
    async (req) => {
      const imp = await pool.query('SELECT 1 FROM imports WHERE id = $1', [req.params.id]);
      if (!imp.rows[0]) throw notFound('import', req.params.id);
      const { cursor, limit } = req.query;
      const { rows } = await pool.query(
        `SELECT id, line_no, message, raw FROM import_errors
         WHERE import_id = $1 AND ($2::bigint IS NULL OR id > $2) ORDER BY id LIMIT $3`,
        [req.params.id, cursor ?? null, limit + 1],
      );
      return toPage(
        rows.map((r) => ({ id: r.id, lineNo: r.line_no, message: r.message, raw: r.raw })),
        limit,
      );
    },
  );

  app.post(
    '/imports/:id/retry',
    {
      schema: {
        tags: ['imports'],
        description:
          'Re-queues a failed import (status back to pending + a new import job). The worker resumes after rows_committed and re-checks the file sha256. 409 if not failed, campaign running, or the stored file is gone (file_missing).',
        params: idParams,
        response: { 202: importOut },
      },
    },
    async (req, reply) => {
      await retryImport(pool, req.params.id);
      const { rows } = await pool.query(`SELECT ${COLS} FROM imports WHERE id = $1`, [req.params.id]);
      return reply.code(202).send(row(rows[0]));
    },
  );

  app.delete(
    '/imports/:id',
    {
      schema: {
        tags: ['imports'],
        description:
          'Deletes a failed import with its committed transactions and import errors (one transaction), then its stored file. Frees the (campaign, side, sha256) so a corrected file can be uploaded. 409 if not failed or campaign running.',
        params: idParams,
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      const { filePath } = await deleteImport(pool, req.params.id);
      // After the commit, best effort: a leftover file is harmless (nothing references it any more).
      if (filePath) {
        await rm(filePath, { force: true }).catch((err) => req.log.error({ err, importId: req.params.id }, 'could not remove import file'));
      }
      return reply.code(204).send(null);
    },
  );
};
