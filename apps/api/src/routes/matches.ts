import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { matchesPage, rejectMatch, validateMatch } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, idParams, page, pageQuery, requireCampaign, toPage } from '../http.js';

export const MATCH_STATUSES = ['auto', 'proposed', 'validated', 'rejected'] as const;

const itemOut = z.object({
  transactionId: z.string(),
  side: z.enum(['ledger', 'bank']),
  active: z.boolean(),
  externalId: z.string().nullable(),
  amountMinor: z.string(),
  currency: z.string(),
  bookedOn: z.string(),
});

export const matchOut = z.object({
  id: z.string(),
  status: z.enum(MATCH_STATUSES),
  kind: z.string(),
  pass: z.number(),
  score: z.number(),
  runId: z.string().nullable(),
  createdAt: z.string(),
  items: z.array(itemOut),
});

const reviewOut = z.object({ id: z.string(), status: z.string() });

export const matchesRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/campaigns/:id/matches',
    {
      schema: {
        tags: ['matches'],
        params: idParams,
        querystring: pageQuery.extend({ status: z.enum(MATCH_STATUSES).optional() }),
        response: { 200: page(matchOut) },
      },
    },
    async (req) => {
      await requireCampaign(pool, req.params.id);
      const { limit } = req.query;
      return toPage(await matchesPage(pool, req.params.id, { ...req.query, limit: limit + 1 }), limit);
    },
  );

  app.post(
    '/matches/:id/validate',
    { schema: { tags: ['review'], params: idParams, response: { 200: reviewOut } } },
    async (req) => {
      await validateMatch(pool, req.params.id);
      return { id: req.params.id, status: 'validated' };
    },
  );

  app.post(
    '/matches/:id/reject',
    { schema: { tags: ['review'], params: idParams, response: { 200: reviewOut } } },
    async (req) => {
      await rejectMatch(pool, req.params.id);
      return { id: req.params.id, status: 'rejected' };
    },
  );
};
