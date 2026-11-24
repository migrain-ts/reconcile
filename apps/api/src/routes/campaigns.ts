import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ruleSetSchema } from '@reconcile/core';
import { createCampaign } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, idParams, notFound, page, pageQuery, toPage } from '../http.js';

const campaignOut = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  createdAt: z.string(),
});

const campaignDetail = campaignOut.extend({
  ruleSet: z.unknown(),
  latestRun: z.object({ id: z.string(), status: z.string() }).nullable(),
});

const row = (r: { id: string; name: string; status: string; created_at: Date }) => ({
  id: r.id,
  name: r.name,
  status: r.status,
  createdAt: r.created_at.toISOString(),
});

export const campaignsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/campaigns',
    { schema: { tags: ['campaigns'], querystring: pageQuery, response: { 200: page(campaignOut) } } },
    async (req) => {
      const { cursor, limit } = req.query;
      const { rows } = await pool.query(
        `SELECT id, name, status, created_at FROM campaigns
         WHERE ($1::bigint IS NULL OR id > $1) ORDER BY id LIMIT $2`,
        [cursor ?? null, limit + 1],
      );
      return toPage(rows.map(row), limit);
    },
  );

  app.post(
    '/campaigns',
    {
      schema: {
        tags: ['campaigns'],
        body: z.object({ name: z.string().min(1).max(200), ruleSet: ruleSetSchema.optional() }),
        response: { 201: campaignOut },
      },
    },
    async (req, reply) => {
      const { id } = await createCampaign(pool, req.body);
      const { rows } = await pool.query('SELECT id, name, status, created_at FROM campaigns WHERE id = $1', [id]);
      return reply.code(201).send(row(rows[0]));
    },
  );

  app.get(
    '/campaigns/:id',
    { schema: { tags: ['campaigns'], params: idParams, response: { 200: campaignDetail } } },
    async (req) => {
      const { rows } = await pool.query(
        `SELECT c.id, c.name, c.status, c.created_at, rs.definition,
                (SELECT json_build_object('id', r.id::text, 'status', r.status) FROM campaign_runs r
                 WHERE r.campaign_id = c.id ORDER BY r.id DESC LIMIT 1) AS latest_run
         FROM campaigns c LEFT JOIN rule_sets rs ON rs.id = c.rule_set_id WHERE c.id = $1`,
        [req.params.id],
      );
      if (!rows[0]) throw notFound('campaign', req.params.id);
      return { ...row(rows[0]), ruleSet: rows[0].definition, latestRun: rows[0].latest_run };
    },
  );
};
