import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ANOMALY_TYPES } from '@reconcile/core';
import { resolveAnomaly } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, idParams, page, pageQuery, requireCampaign, toPage } from '../http.js';

const anomalyOut = z.object({
  id: z.string(),
  type: z.enum(ANOMALY_TYPES),
  status: z.enum(['open', 'accepted', 'dismissed']),
  runId: z.string().nullable(),
  transactionIds: z.array(z.string()),
  details: z.unknown(),
  note: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const anomaliesRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/campaigns/:id/anomalies',
    {
      schema: {
        tags: ['anomalies'],
        params: idParams,
        querystring: pageQuery.extend({ type: z.enum(ANOMALY_TYPES).optional() }),
        response: { 200: page(anomalyOut) },
      },
    },
    async (req) => {
      await requireCampaign(pool, req.params.id);
      const { cursor, limit, type } = req.query;
      const params: unknown[] = [req.params.id];
      let where = 'campaign_id = $1';
      if (type) where += ` AND type = $${params.push(type)}`;
      if (cursor) where += ` AND id > $${params.push(cursor)}`;
      const { rows } = await pool.query(
        `SELECT id, type, status, run_id, transaction_ids::text[] AS transaction_ids, details, note, resolved_at, created_at
         FROM anomalies WHERE ${where} ORDER BY id LIMIT $${params.push(limit + 1)}`,
        params,
      );
      const items = rows.map((r) => ({
        id: r.id,
        type: r.type,
        status: r.status,
        runId: r.run_id,
        transactionIds: r.transaction_ids,
        details: r.details,
        note: r.note,
        resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      }));
      return toPage(items, limit);
    },
  );

  app.post(
    '/anomalies/:id/resolve',
    {
      schema: {
        tags: ['review'],
        params: idParams,
        body: z.object({ resolution: z.enum(['accepted', 'dismissed']), note: z.string().max(2000).optional() }),
        response: { 200: z.object({ id: z.string(), status: z.string() }) },
      },
    },
    async (req) => {
      await resolveAnomaly(pool, req.params.id, req.body.resolution, req.body.note);
      return { id: req.params.id, status: req.body.resolution };
    },
  );
};
