import Fastify, { type FastifyError, type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Metrics } from '@reconcile/core/observability';
import {
  CampaignNotFoundError,
  ImportStateError,
  InvalidTransitionError,
  NotFoundError,
  ReviewStateError,
  RunAlreadyActiveError,
} from '@reconcile/db';
import { type App, type Deps, HttpError } from './http.js';
import { anomaliesRoutes } from './routes/anomalies.js';
import { campaignsRoutes } from './routes/campaigns.js';
import { DEFAULT_MAX_UPLOAD_BYTES, importsRoutes } from './routes/imports.js';
import { matchesRoutes } from './routes/matches.js';
import { profilesRoutes } from './routes/profiles.js';
import { reportsRoutes } from './routes/reports.js';
import { runsRoutes } from './routes/runs.js';
import { transactionsRoutes } from './routes/transactions.js';

export type { Deps } from './http.js';

export interface ServerOptions {
  /** Fastify logger option (main.ts: pino on; tests: off). */
  logger?: FastifyServerOptions['logger'];
  /** Allowed CORS origin(s); CORS is disabled when absent. */
  corsOrigin?: string[];
  /** When set: request durations are recorded and `GET /metrics` serves the registry. */
  metrics?: Metrics;
}

/** Maps any thrown error to a status and a public body. Never leaks stacks or SQL. */
function toHttp(err: FastifyError | Error): { status: number; body: Record<string, unknown> } {
  if (hasZodFastifySchemaValidationErrors(err)) {
    return { status: 400, body: { error: 'bad_request', message: err.message, issues: err.validation } };
  }
  if (err instanceof HttpError) return { status: err.statusCode, body: { error: err.error, message: err.message, ...err.extra } };
  if (err instanceof NotFoundError || err instanceof CampaignNotFoundError) {
    return { status: 404, body: { error: 'not_found', message: err.message } };
  }
  if (err instanceof ReviewStateError) {
    // RUN_ACTIVE: same public error as the export of a running campaign.
    return { status: 409, body: { error: err.code === 'RUN_ACTIVE' ? 'campaign_running' : 'conflict', code: err.code, message: err.message } };
  }
  if (err instanceof RunAlreadyActiveError) return { status: 409, body: { error: 'conflict', code: 'RUN_ALREADY_ACTIVE', message: err.message } };
  if (err instanceof ImportStateError) {
    return { status: 409, body: { error: err.code === 'FILE_MISSING' ? 'file_missing' : 'conflict', code: err.code, message: err.message } };
  }
  if (err instanceof InvalidTransitionError) return { status: 409, body: { error: 'conflict', code: 'INVALID_TRANSITION', message: err.message } };
  // Fastify / plugin client errors (malformed JSON, body too large, multipart limits...): their messages are safe.
  const sc = (err as FastifyError).statusCode;
  if (sc && sc >= 400 && sc < 500) {
    return { status: sc, body: { error: sc === 413 ? 'payload_too_large' : 'bad_request', message: err.message } };
  }
  return { status: 500, body: { error: 'internal_error', message: 'internal server error' } };
}

export function buildServer(deps: Deps, opts: ServerOptions = {}): App {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((err, req, reply) => {
    const { status, body } = toHttp(err as FastifyError);
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.code(status).send(body);
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: 'not_found', message: `route ${req.method} ${req.url.split('?')[0]} not found` }),
  );

  const { metrics } = opts;
  if (metrics) {
    // Route PATTERN (e.g. /campaigns/:id), never the raw URL: bounded label cardinality.
    app.addHook('onResponse', async (req, reply) => {
      metrics.httpDuration.observe(
        { method: req.method, route: req.routeOptions.url ?? 'unmatched', status: String(reply.statusCode) },
        reply.elapsedTime / 1000,
      );
    });
    app.get('/metrics', { schema: { hide: true } }, async (_req, reply) =>
      reply.type(metrics.registry.contentType).send(await metrics.registry.metrics()),
    );
  }

  // Every method the routes expose (DELETE /imports/:id included; the plugin default is GET,HEAD,POST).
  if (opts.corsOrigin?.length) app.register(cors, { origin: opts.corsOrigin, methods: ['GET', 'HEAD', 'POST', 'DELETE'] });
  app.register(multipart, { limits: { fileSize: deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES, files: 1 } });
  app.register(swagger, {
    openapi: {
      info: {
        title: 'Reconcile API',
        description: 'Bank reconciliation. int8 ids and amounts are strings. No authentication (non-goal).',
        version: '0.0.0',
      },
    },
    transform: jsonSchemaTransform,
  });
  app.register(swaggerUi, { routePrefix: '/docs' });

  for (const routes of [
    profilesRoutes,
    campaignsRoutes,
    importsRoutes,
    runsRoutes,
    matchesRoutes,
    anomaliesRoutes,
    reportsRoutes,
    transactionsRoutes,
  ]) {
    app.register(routes, deps);
  }
  return app;
}
