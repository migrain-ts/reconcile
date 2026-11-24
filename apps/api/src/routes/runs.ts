import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { ServerResponse } from 'node:http';
import { inTx, markImportsDone, relaunchCampaign, startRunIn } from '@reconcile/db';
import type { Pool } from 'pg';
import { z } from 'zod';
import { type Deps, HttpError, idParams, notFound } from '../http.js';

export const PROGRESS_POLL_MS = 1000;
const TERMINAL = new Set(['completed', 'partial', 'failed']);

const runOut = z.object({ runId: z.string() });

export interface Progress {
  runId: string;
  status: string;
  phases: { phase: number; kind: string; done: number; total: number; failed: number }[];
}

/** Run status + job counts per phase (jobs_run_idx). null if the run does not exist. */
export async function runProgress(pool: Pool, runId: string): Promise<Progress | null> {
  const { rows } = await pool.query(
    `SELECT r.status, j.phase, j.kind, count(j.id)::int AS total,
            (count(*) FILTER (WHERE j.status = 'done'))::int AS done,
            (count(*) FILTER (WHERE j.status = 'failed'))::int AS failed
     FROM campaign_runs r LEFT JOIN jobs j ON j.run_id = r.id
     WHERE r.id = $1 GROUP BY r.status, j.phase, j.kind ORDER BY j.phase`,
    [runId],
  );
  if (!rows[0]) return null;
  return {
    runId,
    status: rows[0].status,
    phases: rows.filter((r) => r.phase !== null).map((r) => ({ phase: r.phase, kind: r.kind, done: r.done, total: r.total, failed: r.failed })),
  };
}

export const runsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  // Open SSE responses, ended on server close (preClose) so shutdown never waits for a run.
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const s of streams) s.end();
  });

  app.post(
    '/campaigns/:id/runs',
    {
      schema: {
        tags: ['runs'],
        description: 'Starts a run. The campaign must have every import done, with at least one ledger and one bank import.',
        params: idParams,
        response: { 201: runOut },
      },
    },
    async (req, reply) => {
      const id = req.params.id;
      await markImportsDone(pool, id); // draft -> ready once every import is done (CampaignNotFoundError -> 404)
      const out = await inTx(pool, async (c) => {
        await c.query('SELECT 1 FROM campaigns WHERE id = $1 FOR UPDATE', [id]); // serializes with uploads
        const pending = await c.query(`SELECT count(*)::int AS n FROM imports WHERE campaign_id = $1 AND status <> 'done'`, [id]);
        if (pending.rows[0].n > 0) {
          throw new HttpError(409, 'imports_pending', `campaign ${id} has ${pending.rows[0].n} import(s) not done`);
        }
        return startRunIn(c, id);
      });
      return reply.code(201).send(out);
    },
  );

  app.post(
    '/campaigns/:id/relaunch',
    {
      schema: {
        tags: ['runs'],
        description: 'New run of a completed, partial or failed campaign (keeps validated/rejected matches and resolved anomalies).',
        params: idParams,
        response: { 201: runOut },
      },
    },
    async (req, reply) => reply.code(201).send(await relaunchCampaign(pool, req.params.id)),
  );

  app.get(
    '/runs/:id/progress',
    {
      schema: {
        tags: ['runs'],
        description:
          'Server-Sent Events: one `progress` event `{ runId, status, phases: [{ phase, kind, done, total, failed }] }` at once, then on every change (polled every second); the stream ends when the run is completed, partial or failed.',
        params: idParams,
        produces: ['text/event-stream'],
      },
    },
    async (req, reply) => {
      const runId = req.params.id;
      const first = await runProgress(pool, runId);
      if (!first) throw notFound('run', runId);
      reply.hijack();
      const raw = reply.raw;
      for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) raw.setHeader(k, v); // e.g. CORS
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      streams.add(raw);
      let timer: NodeJS.Timeout | undefined;
      let last = '';
      const stop = (): void => {
        clearTimeout(timer);
        timer = undefined;
        streams.delete(raw);
        if (!raw.writableEnded) raw.end();
      };
      raw.on('close', stop); // client disconnect or end
      const emit = (p: Progress): boolean => {
        const data = JSON.stringify(p);
        if (data !== last) raw.write(`event: progress\ndata: ${data}\n\n`);
        last = data;
        return TERMINAL.has(p.status);
      };
      const tick = async (): Promise<void> => {
        if (raw.writableEnded) return;
        try {
          const p = await runProgress(pool, runId);
          if (raw.writableEnded) return;
          if (!p || emit(p)) return stop();
        } catch (err) {
          req.log.error({ err, runId }, 'run progress poll failed');
          return stop();
        }
        timer = setTimeout(tick, PROGRESS_POLL_MS);
      };
      if (emit(first)) stop();
      else timer = setTimeout(tick, PROGRESS_POLL_MS);
    },
  );
};
