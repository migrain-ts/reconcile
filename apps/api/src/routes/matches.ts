import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { rejectMatch, validateMatch } from '@reconcile/db';
import type { Pool } from 'pg';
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
export type MatchOut = z.infer<typeof matchOut>;

/**
 * One keyset page of a campaign's matches with their items (inactive ones included: a rejected
 * match keeps its pair). Index-served: matches (campaign_id, [status,] id), then match_items_match_idx
 * and the transactions PK per match.
 */
export async function matchesPage(
  pool: Pool,
  campaignId: string,
  opts: { status?: string; cursor?: string; limit: number },
): Promise<MatchOut[]> {
  const params: unknown[] = [campaignId];
  let where = 'm.campaign_id = $1';
  if (opts.status) where += ` AND m.status = $${params.push(opts.status)}`;
  if (opts.cursor) where += ` AND m.id > $${params.push(opts.cursor)}`;
  const { rows } = await pool.query(
    `SELECT m.id, m.status, m.kind, m.pass, m.score, m.run_id, m.created_at, it.items
     FROM (SELECT * FROM matches m WHERE ${where} ORDER BY m.id LIMIT $${params.push(opts.limit)}) m
     CROSS JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object(
                'transactionId', t.id::text, 'side', mi.side, 'active', mi.active, 'externalId', t.external_id,
                'amountMinor', t.amount_minor::text, 'currency', t.currency, 'bookedOn', to_char(t.booked_on, 'YYYY-MM-DD'))
              ORDER BY mi.side DESC, t.id), '[]') AS items
       FROM match_items mi JOIN transactions t ON t.id = mi.transaction_id
       WHERE mi.match_id = m.id) it
     ORDER BY m.id`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    kind: r.kind,
    pass: r.pass,
    score: r.score,
    runId: r.run_id,
    createdAt: r.created_at.toISOString(),
    items: r.items,
  }));
}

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
