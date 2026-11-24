import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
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

/**
 * R22: matched = in an active item of an `auto` or `validated` match (proposed counts as unmatched).
 * OFFSET 0 keeps it a correlated SubPlan: one match_items_active_tx_uq probe (+ matches PK) per
 * listed row. Without it the planner hashed the whole match_items x matches join per request.
 */
const MATCHED = `EXISTS (SELECT 1 FROM match_items mi JOIN matches m ON m.id = mi.match_id
  WHERE mi.transaction_id = t.id AND mi.active AND m.status IN ('auto', 'validated') OFFSET 0)`;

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
      const params: unknown[] = [req.params.id];
      let where = 't.campaign_id = $1';
      if (side) where += ` AND t.side = $${params.push(side)}`;
      if (cursor) where += ` AND t.id > $${params.push(cursor)}`;
      if (matched) where += matched === 'true' ? ` AND ${MATCHED}` : ` AND NOT ${MATCHED}`;
      const { rows } = await pool.query(
        `SELECT t.id, t.side, t.external_id, t.amount_minor::text AS amount_minor, t.currency,
                to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on, t.reference_norm, t.counterparty_norm, t.label_norm,
                t.import_id, ${matched ? `${matched === 'true'}` : MATCHED} AS matched
         FROM transactions t WHERE ${where} ORDER BY t.id LIMIT $${params.push(limit + 1)}`,
        params,
      );
      const items = rows.map((r) => ({
        id: r.id,
        side: r.side,
        externalId: r.external_id,
        amountMinor: r.amount_minor,
        currency: r.currency,
        bookedOn: r.booked_on,
        reference: r.reference_norm,
        counterparty: r.counterparty_norm,
        label: r.label_norm,
        importId: r.import_id,
        matched: r.matched,
      }));
      return toPage(items, limit);
    },
  );
};
