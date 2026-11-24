import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { transactionsPage } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, idParams, page, pageQuery, requireCampaign, toPage } from '../http.js';

const txOut = z.object({
  id: z.string(),
  side: z.enum(['ledger', 'bank']),
  externalId: z.string().nullable(),
  amountMinor: z.string(),
  currency: z.string(),
  bookedOn: z.string(),
  reference: z.string(),
  counterparty: z.string(),
  label: z.string(),
  importId: z.string().nullable(),
  matched: z.boolean(),
});

export const transactionsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/campaigns/:id/transactions',
    {
      schema: {
        tags: ['transactions'],
        description: 'Normalised transactions (reference/counterparty/label are the normalised forms). `matched` follows R22.',
        params: idParams,
        querystring: pageQuery.extend({
          side: z.enum(['ledger', 'bank']).optional(),
          matched: z.enum(['true', 'false']).optional(),
        }),
        response: { 200: page(txOut) },
      },
    },
    async (req) => {
      await requireCampaign(pool, req.params.id);
      const { cursor, limit, side, matched } = req.query;
      const rows = await transactionsPage(pool, req.params.id, {
        side,
        cursor,
        matched: matched === undefined ? undefined : matched === 'true',
        limit: limit + 1,
      });
      return toPage(rows, limit);
    },
  );
};
