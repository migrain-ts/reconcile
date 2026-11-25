import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ANOMALY_TYPES } from '@reconcile/core';
import { anomaliesPage, resolveAnomaly } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, idParams, page, pageQuery, requireCampaign, toPage } from '../http.js';

const ANOMALY_STATUSES = ['open', 'accepted', 'dismissed'] as const;

const anomalyOut = z.object({
  id: z.string(),
  type: z.enum(ANOMALY_TYPES),
  status: z.enum(ANOMALY_STATUSES),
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
        querystring: pageQuery.extend({ type: z.enum(ANOMALY_TYPES).optional(), status: z.enum(ANOMALY_STATUSES).optional() }),
        response: { 200: page(anomalyOut) },
      },
    },
    async (req) => {
      await requireCampaign(pool, req.params.id);
      const { cursor, limit, type, status } = req.query;
      const items = await anomaliesPage(pool, req.params.id, { type, status, cursor, limit: limit + 1 });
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
