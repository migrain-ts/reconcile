import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMetrics } from '@reconcile/core/observability';
import { withTestDb } from '@reconcile/db/testing';
import { buildServer } from './server.js';

it('GET /metrics: HTTP durations labelled by route pattern, hidden from OpenAPI', () =>
  withTestDb(async (pool) => {
    const root = await mkdtemp(join(tmpdir(), 'api-metrics-'));
    const metrics = createMetrics();
    const app = buildServer({ pool, uploadDir: root }, { metrics });
    try {
      await app.ready();
      expect((await app.inject({ method: 'GET', url: '/campaigns/123' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/campaigns/456' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/nowhere/789' })).statusCode).toBe(404);
      const r = await app.inject({ method: 'GET', url: '/metrics' });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toMatch(/text\/plain/);
      expect(r.body).toContain(
        'reconcile_http_request_duration_seconds_count{method="GET",route="/campaigns/:id",status="404"} 2',
      );
      expect(r.body).toContain('reconcile_http_request_duration_seconds_count{method="GET",route="unmatched",status="404"} 1');
      expect(r.body).toContain('process_resident_memory_bytes');
      expect(r.body).not.toMatch(/="[^"]*(123|456|789)/); // no raw URL in a label
      const doc = await app.inject({ method: 'GET', url: '/docs/json' });
      expect(Object.keys(doc.json().paths)).not.toContain('/metrics');
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }));

it('no metrics option: no /metrics route', () =>
  withTestDb(async (pool) => {
    const app = buildServer({ pool, uploadDir: tmpdir() });
    try {
      expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  }));
