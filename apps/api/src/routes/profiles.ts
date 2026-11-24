import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sourceProfileSchema } from '@reconcile/ingest';
import { z } from 'zod';
import { type Deps, HttpError, page, pageQuery, toPage } from '../http.js';

const profileOut = z.object({ id: z.string(), name: z.string(), profile: z.unknown(), createdAt: z.string() });

const row = (r: { id: string; name: string; mapping: unknown; created_at: Date }) => ({
  id: r.id,
  name: r.name,
  profile: r.mapping,
  createdAt: r.created_at.toISOString(),
});

/** Source profiles: the whole profile JSON is stored in `source_profiles.mapping` (read by the import handler). */
export const profilesRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/profiles',
    { schema: { tags: ['profiles'], querystring: pageQuery, response: { 200: page(profileOut) } } },
    async (req) => {
      const { cursor, limit } = req.query;
      const { rows } = await pool.query(
        `SELECT id, name, mapping, created_at FROM source_profiles
         WHERE ($1::bigint IS NULL OR id > $1) ORDER BY id LIMIT $2`,
        [cursor ?? null, limit + 1],
      );
      return toPage(rows.map(row), limit);
    },
  );

  app.post(
    '/profiles',
    {
      schema: {
        tags: ['profiles'],
        body: z.object({ name: z.string().min(1).max(200), profile: sourceProfileSchema }),
        response: { 201: profileOut },
      },
    },
    async (req, reply) => {
      try {
        const { rows } = await pool.query(
          `INSERT INTO source_profiles (name, mapping) VALUES ($1, $2) RETURNING id, name, mapping, created_at`,
          [req.body.name, JSON.stringify(req.body.profile)],
        );
        return reply.code(201).send(row(rows[0]));
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HttpError(409, 'conflict', `profile "${req.body.name}" already exists`);
        throw e;
      }
    },
  );
};
