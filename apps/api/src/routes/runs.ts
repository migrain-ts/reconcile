import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { ServerResponse } from 'node:http';
import { analyzeTransactions, inTx, markImportsDone, relaunchCampaign, runProgress, startRunIn, type RunProgress } from '@reconcile/db';
import { z } from 'zod';
import { type Deps, HttpError, idParams, notFound } from '../http.js';

export const PROGRESS_POLL_MS = 1000;
/** SSE keep-alive comment period, so idle proxies do not drop a long run's stream. */
export const PROGRESS_PING_MS = 20_000;
const TERMINAL = new Set(['completed', 'partial', 'failed']);

const runOut = z.object({ runId: z.string() });

export const runsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool, progressPollMs, progressPingMs }) => {
  const pollMs = progressPollMs ?? PROGRESS_POLL_MS;
  const pingMs = progressPingMs ?? PROGRESS_PING_MS;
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
      await analyzeTransactions(pool); // R31: planner statistics before the passes, no lock held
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
          'Server-Sent Events: one `progress` event `{ runId, status, phases: [{ phase, kind, done, total, failed }] }` at once, then on every change (polled every second), and a `: ping` comment every 20 s; the stream ends when the run is completed, partial or failed.',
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
      const ping = setInterval(() => raw.write(': ping\n\n'), pingMs);
      let last = '';
      const stop = (): void => {
        clearTimeout(timer);
        clearInterval(ping);
        timer = undefined;
        streams.delete(raw);
        if (!raw.writableEnded) raw.end();
      };
      raw.on('close', stop); // client disconnect or end
      const emit = (p: RunProgress): boolean => {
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
        timer = setTimeout(tick, pollMs);
      };
      if (emit(first)) stop();
      else timer = setTimeout(tick, pollMs);
    },
  );
};
