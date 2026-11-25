import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, createMetrics, initTracing, loggerOptions } from './observability.js';

const dashboard = JSON.parse(
  readFileSync(new URL('../../../observability/grafana/dashboards/reconcile.json', import.meta.url), 'utf8'),
) as { panels: { title: string; targets?: { expr: string }[] }[] };

describe('observability', () => {
  it('every dashboard expr references only metrics produced by createMetrics', async () => {
    const { registry } = createMetrics();
    const names = new Set((await registry.getMetricsAsJSON()).map((m) => m.name));
    const exprs = dashboard.panels.flatMap((p) => (p.targets ?? []).map((t) => t.expr));
    expect(exprs.length).toBeGreaterThanOrEqual(7);
    for (const expr of exprs) {
      // A metric reference is a name followed by a selector `{` or a range `[`.
      const used = [...expr.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)\s*[{[]/g)].map((m) => m[1]!);
      expect(used.length, expr).toBeGreaterThan(0);
      for (const u of used) expect(names, `${u} in ${expr}`).toContain(u.replace(/_(bucket|sum|count)$/, ''));
      // Labels in `by (...)` and `{...}` must be declared by those metrics (+ le, and the scrape labels job/instance).
      const declared = new Set(['le', 'job', 'instance']);
      for (const u of used) {
        const m = registry.getSingleMetric(u.replace(/_(bucket|sum|count)$/, '')) as unknown as { labelNames?: string[] };
        for (const l of m.labelNames ?? []) declared.add(l);
      }
      const labels = [
        ...[...expr.matchAll(/\bby\s*\(([^)]*)\)/g)].flatMap((m) => m[1]!.split(',')),
        ...[...expr.matchAll(/\{([^}]*)\}/g)].flatMap((m) => m[1]!.split(',').map((p) => p.split(/=~|!=|!~|=/)[0]!)),
      ].map((l) => l.trim()).filter(Boolean);
      for (const l of labels) expect(declared, `label ${l} in ${expr}`).toContain(l);
    }
  });

  it('the main @reconcile/core entry stays free of pino / prom-client / @opentelemetry', () => {
    const src = new URL('.', import.meta.url);
    const index = readFileSync(new URL('index.ts', src), 'utf8');
    expect(index).not.toMatch(/observability/);
    for (const f of readdirSync(src).filter((f) => f.endsWith('.ts') && !f.startsWith('observability'))) {
      expect(readFileSync(new URL(f, src), 'utf8'), f).not.toMatch(/from ['"](pino|prom-client|@opentelemetry\/)/);
    }
  });

  it('two registries are independent (no global registry)', async () => {
    const a = createMetrics();
    const b = createMetrics();
    a.jobs.inc({ kind: 'pass1', status: 'done' });
    expect(await a.registry.metrics()).toContain('reconcile_jobs_total{kind="pass1",status="done"} 1');
    expect(await b.registry.metrics()).not.toContain('status="done"');
  });

  it('initTracing: nothing without OTEL_EXPORTER_OTLP_ENDPOINT, an SDK with it', async () => {
    expect(await initTracing('t', {})).toBeNull();
    const stop = await initTracing('t', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' });
    expect(stop).toBeTypeOf('function');
    await stop!();
  });

  it('logger: JSON lines, level from LOG_LEVEL (default info)', () => {
    expect(loggerOptions({}).level).toBe('info');
    expect(loggerOptions({ LOG_LEVEL: 'debug' }).level).toBe('debug');
    const out: string[] = [];
    const destination = new Writable({ write: (c, _e, cb) => (out.push(String(c)), cb()) });
    const log = createLogger({ destination, env: { LOG_LEVEL: 'warn' } });
    log.info('hidden');
    log.child({ jobId: '7' }).warn({ x: 1 }, 'shown');
    expect(out.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ level: 40, jobId: '7', x: 1, msg: 'shown' })]);
  });
});
