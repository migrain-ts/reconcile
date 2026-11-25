import { mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { defaultMix, generateDataset } from '@reconcile/bench';
import { withTestDb } from '@reconcile/db/testing';
import { presets } from '@reconcile/ingest';
import { handlers, runWorker } from '@reconcile/worker';
import { buildServer, type Deps } from './server.js';
import { csvCell, EXPORT_PAGE } from './routes/reports.js';

const silent = { info() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Fn = (app: FastifyInstance, pool: Pool, uploadDir: string) => Promise<void>;

type AppOpts = Omit<Deps, 'pool' | 'uploadDir'> & { wrap?: (pool: Pool) => Pool };

function withApp(fn: Fn, opts: AppOpts = {}): Promise<void> {
  return withTestDb(async (pool) => {
    const root = await mkdtemp(join(tmpdir(), 'api-test-'));
    const uploadDir = join(root, 'uploads');
    const { wrap, ...rest } = opts;
    const app = buildServer({ pool: wrap ? wrap(pool) : pool, uploadDir, ...rest });
    try {
      await app.ready();
      await fn(app, pool, uploadDir);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

/** Wraps a pool: `onQuery(sql)` sees every pool.query; it may throw to make that query fail. */
function intercept(onQuery: (sql: string) => void): (pool: Pool) => Pool {
  return (pool) =>
    new Proxy(pool, {
      get(t, k) {
        if (k === 'query') {
          return (sql: string, params?: unknown[]) => {
            try {
              onQuery(sql);
            } catch (e) {
              return Promise.reject(e);
            }
            return t.query(sql, params);
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as Pool;
}

/** Runs the real worker (inline) until no job is queued or running. */
async function drain(pool: Pool): Promise<void> {
  const ac = new AbortController();
  const p = runWorker({ pool, handlers, concurrency: 2, leaseSeconds: 30, maxAttempts: 1, pollMs: 10, signal: ac.signal, logger: silent });
  for (let i = 0; i < 6000; i++) {
    await sleep(20);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued', 'running')`);
    if (rows[0].n === 0) break;
  }
  ac.abort();
  await p;
}

function multipart(filename: string, content: Buffer | string) {
  const boundary = '----reconcile-test-boundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/csv\r\n\r\n`;
  const payload = Buffer.concat([Buffer.from(head), Buffer.from(content), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function createProfile(app: FastifyInstance, name = 'fr'): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/profiles', payload: { name, profile: presets.csvFr } });
  expect(r.statusCode).toBe(201);
  return r.json().id;
}

async function createCampaign(app: FastifyInstance, name = 'c'): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/campaigns', payload: { name } });
  expect(r.statusCode).toBe(201);
  return r.json().id;
}

function upload(app: FastifyInstance, campaignId: string, side: string, profileId: string, filename: string, content: Buffer | string) {
  const { payload, headers } = multipart(filename, content);
  return app.inject({ method: 'POST', url: `/campaigns/${campaignId}/imports?side=${side}&profileId=${profileId}`, payload, headers });
}

/** Follows nextCursor until exhausted; returns every item. */
async function walk(app: FastifyInstance, url: string, limit: number): Promise<{ id: string }[]> {
  const all: { id: string }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const r: { statusCode: number; json: () => { items: { id: string }[]; nextCursor: string | null } } = await app.inject({ method: 'GET', url: `${url}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}` });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.items.length).toBeLessThanOrEqual(limit);
    all.push(...body.items);
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  return all;
}

/** Seeds n one-to-one auto matches (2n transactions) directly in SQL. */
async function seedMatches(pool: Pool, campaignId: string, n: number): Promise<void> {
  await pool.query(
    `INSERT INTO transactions (campaign_id, side, external_id, amount_minor, currency, booked_on, bucket)
     SELECT $1, s.side, s.side || '-' || g, g * 100 - 50, 'EUR', DATE '2025-01-01' + (g % 300), 0
     FROM generate_series(1, $2::int) g CROSS JOIN (VALUES ('ledger'), ('bank')) s(side)`,
    [campaignId, n],
  );
  await pool.query(
    `WITH m AS (
       INSERT INTO matches (campaign_id, pass, score, status, kind)
       SELECT $1, 1, 1, 'auto', 'one_to_one' FROM generate_series(1, $2::int) RETURNING id)
     SELECT count(*) FROM m`,
    [campaignId, n],
  );
  await pool.query(
    `INSERT INTO match_items (match_id, transaction_id, campaign_id, side)
     SELECT m.id, t.id, $1, t.side
     FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM matches WHERE campaign_id = $1) m
     JOIN (SELECT id, side, row_number() OVER (PARTITION BY side ORDER BY id) rn FROM transactions WHERE campaign_id = $1) t
       ON t.rn = m.rn`,
    [campaignId],
  );
}

describe('api end to end', () => {
  it('profile -> campaign -> upload ledger+bank -> imports -> run -> report, listings, export, review, relaunch', () =>
    withApp(async (app, pool, uploadDir) => {
      const data = await mkdtemp(join(tmpdir(), 'api-data-'));
      try {
        const gen = await generateDataset({ seed: 7, total: 4000, mix: defaultMix }, data);
        const profileId = await createProfile(app);
        const c = await createCampaign(app, 'e2e');

        const ledger = await readFile(gen.ledgerPath);
        const up1 = await upload(app, c, 'ledger', profileId, 'ledger.csv', ledger);
        expect(up1.statusCode).toBe(201);
        expect(up1.json()).toMatchObject({ side: 'ledger', status: 'pending', originalName: 'ledger.csv' });
        expect(up1.json().sha256).toMatch(/^[0-9a-f]{64}$/);
        const up2 = await upload(app, c, 'bank', profileId, 'bank.csv', await readFile(gen.bankPath));
        expect(up2.statusCode).toBe(201);

        // Same file, same side again -> 409, and the temporary file is removed.
        const before = await readdir(uploadDir);
        const dup = await upload(app, c, 'ledger', profileId, 'again.csv', ledger);
        expect(dup.statusCode).toBe(409);
        expect(dup.json()).toMatchObject({ error: 'duplicate_import', importId: up1.json().id });
        expect(await readdir(uploadDir)).toEqual(before);

        // Running before the imports are processed -> 409.
        expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).statusCode).toBe(409);

        await drain(pool);
        const imps = await app.inject({ method: 'GET', url: `/campaigns/${c}/imports` });
        expect(imps.json().items.map((i: { status: string }) => i.status)).toEqual(['done', 'done']);

        const run = await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` });
        expect(run.statusCode).toBe(201);
        const runId: string = run.json().runId;
        expect(runId).toMatch(/^\d+$/);
        // Second start while active -> 409.
        expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).statusCode).toBe(409);
        await drain(pool);

        const camp = await app.inject({ method: 'GET', url: `/campaigns/${c}` });
        expect(camp.json()).toMatchObject({ id: c, status: 'completed', name: 'e2e' });
        const rep = (await app.inject({ method: 'GET', url: `/campaigns/${c}/report` })).json();
        expect(rep.imported).toBe(gen.ledgerRows + gen.bankRows);
        expect(rep.matched).toBeGreaterThan(0);
        expect(rep.matchRate).toBeGreaterThan(0.6);
        expect(rep.matchRate).toBeLessThan(1);
        expect(rep.anomalies.orphan_ledger).toBeGreaterThan(0);

        // Keyset walks: every item exactly once, ids increasing, totals equal the DB counts.
        const count = async (sql: string) => (await pool.query(sql, [c])).rows[0].n as number;
        const txs = await walk(app, `/campaigns/${c}/transactions`, 333);
        expect(txs.length).toBe(rep.imported);
        expect(new Set(txs.map((t) => t.id)).size).toBe(txs.length);
        expect(txs.map((t) => BigInt(t.id))).toEqual([...txs.map((t) => BigInt(t.id))].sort((a, b) => (a < b ? -1 : 1)));
        const t0 = txs[0] as unknown as Record<string, unknown>;
        expect(typeof t0.amountMinor).toBe('string');
        const unmatched = await walk(app, `/campaigns/${c}/transactions?matched=false&side=bank`, 500);
        expect(unmatched.length).toBe(
          await count(`SELECT count(*)::int AS n FROM transactions t WHERE campaign_id = $1 AND side = 'bank' AND NOT EXISTS (
            SELECT 1 FROM match_items mi JOIN matches m ON m.id = mi.match_id
            WHERE mi.transaction_id = t.id AND mi.active AND m.status IN ('auto', 'validated'))`),
        );
        const matchedTx = await walk(app, `/campaigns/${c}/transactions?matched=true`, 500);
        expect(matchedTx.length).toBe(rep.matched);
        const matches = await walk(app, `/campaigns/${c}/matches`, 97);
        expect(matches.length).toBe(await count('SELECT count(*)::int AS n FROM matches WHERE campaign_id = $1'));
        expect(new Set(matches.map((m) => m.id)).size).toBe(matches.length);
        const proposed = await walk(app, `/campaigns/${c}/matches?status=proposed`, 50);
        expect(proposed.length).toBe(await count(`SELECT count(*)::int AS n FROM matches WHERE campaign_id = $1 AND status = 'proposed'`));
        expect(proposed.length).toBeGreaterThan(2);
        const anomalies = await walk(app, `/campaigns/${c}/anomalies`, 211);
        expect(anomalies.length).toBe(await count('SELECT count(*)::int AS n FROM anomalies WHERE campaign_id = $1'));
        const orphans = await walk(app, `/campaigns/${c}/anomalies?type=orphan_bank`, 500);
        expect(orphans.length).toBe(rep.anomalies.orphan_bank);

        // Export JSON: a valid array of every match with its items.
        const ej = await app.inject({ method: 'GET', url: `/campaigns/${c}/export?format=json` });
        expect(ej.statusCode).toBe(200);
        expect(ej.headers['content-type']).toMatch(/application\/json/);
        const exported = JSON.parse(ej.body);
        expect(exported.length).toBe(matches.length);
        expect(exported[0].items.length).toBeGreaterThanOrEqual(2);
        expect(typeof exported[0].items[0].amountMinor).toBe('string');
        const ec = await app.inject({ method: 'GET', url: `/campaigns/${c}/export?format=csv` });
        expect(ec.headers['content-type']).toMatch(/text\/csv/);
        expect(ec.body.trimEnd().split('\n').length).toBe(matches.length + 1);
        expect(ec.body.split('\n')[0]).toBe(
          'match_id,status,kind,pass,score,ledger_ids,bank_ids,ledger_external_ids,bank_external_ids,currency,ledger_amount_minor,bank_amount_minor',
        );

        // Review routes.
        const [p1, p2] = proposed as { id: string }[];
        const v = await app.inject({ method: 'POST', url: `/matches/${p1!.id}/validate` });
        expect(v.statusCode).toBe(200);
        expect(v.json()).toEqual({ id: p1!.id, status: 'validated' });
        expect((await app.inject({ method: 'POST', url: `/matches/${p1!.id}/validate` })).statusCode).toBe(200);
        expect((await app.inject({ method: 'POST', url: `/matches/${p2!.id}/reject` })).json()).toEqual({ id: p2!.id, status: 'rejected' });
        const bad = await app.inject({ method: 'POST', url: `/matches/${p2!.id}/validate` });
        expect(bad.statusCode).toBe(409);
        expect(bad.json()).toMatchObject({ error: 'conflict', code: 'MATCH_REJECTED' });
        expect((await app.inject({ method: 'POST', url: '/matches/999999999/validate' })).statusCode).toBe(404);
        expect((await app.inject({ method: 'POST', url: '/matches/999999999/reject' })).statusCode).toBe(404);
        const a0 = orphans[0]!.id;
        const res = await app.inject({ method: 'POST', url: `/anomalies/${a0}/resolve`, payload: { resolution: 'dismissed', note: 'ok' } });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ id: a0, status: 'dismissed' });
        const res2 = await app.inject({ method: 'POST', url: `/anomalies/${a0}/resolve`, payload: { resolution: 'accepted' } });
        expect(res2.statusCode).toBe(409);
        expect(res2.json().code).toBe('ANOMALY_ALREADY_RESOLVED');
        expect((await app.inject({ method: 'POST', url: `/anomalies/${a0}/resolve`, payload: { resolution: 'maybe' } })).statusCode).toBe(400);
        expect((await app.inject({ method: 'POST', url: '/anomalies/999999999/resolve', payload: { resolution: 'accepted' } })).statusCode).toBe(404);

        // Relaunch: new run; a second relaunch while it is active -> 409.
        const rl = await app.inject({ method: 'POST', url: `/campaigns/${c}/relaunch` });
        expect(rl.statusCode).toBe(201);
        expect(BigInt(rl.json().runId)).toBeGreaterThan(BigInt(runId));
        expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/relaunch` })).statusCode).toBe(409);
        await drain(pool);
        const after = (await app.inject({ method: 'GET', url: `/campaigns/${c}` })).json();
        expect(after.status).toBe('completed');
        const st = await pool.query('SELECT status FROM matches WHERE id = ANY($1::bigint[]) ORDER BY id', [[p1!.id, p2!.id]]);
        expect(st.rows.map((r) => r.status)).toEqual(['validated', 'rejected']);
      } finally {
        await rm(data, { recursive: true, force: true });
      }
    }), 180_000);
});

describe('api validation and errors', () => {
  it('limit > 500, non-numeric ids, bad enums -> 400; unknown ids -> 404; no stack in error bodies', () =>
    withApp(async (app) => {
      const c = await createCampaign(app);
      for (const url of [
        `/campaigns/${c}/transactions?limit=10000`,
        `/campaigns/${c}/matches?limit=501`,
        `/campaigns/${c}/anomalies?limit=0`,
        `/campaigns/${c}/transactions?cursor=abc`,
        `/campaigns/${c}/transactions?matched=maybe`,
        `/campaigns/${c}/transactions?side=both`,
        `/campaigns/${c}/matches?status=nope`,
        `/campaigns/${c}/anomalies?type=nope`,
        `/campaigns/${c}/export?format=xml`,
        '/campaigns/abc',
        '/campaigns/1e3/report',
        '/campaigns/-1/matches',
        '/campaigns/99999999999999999999',
        '/runs/abc/progress',
      ]) {
        const r = await app.inject({ method: 'GET', url });
        expect(r.statusCode, url).toBe(400);
        expect(r.json().error, url).toBe('bad_request');
        expect(r.body, url).not.toMatch(/at .*\.ts:\d+/);
      }
      expect((await app.inject({ method: 'POST', url: '/matches/x1/validate' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/anomalies/1.5/resolve', payload: { resolution: 'accepted' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/campaigns', payload: { name: '' } })).statusCode).toBe(400);
      const badRules = await app.inject({ method: 'POST', url: '/campaigns', payload: { name: 'x', ruleSet: { version: 2 } } });
      expect(badRules.statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/profiles', payload: { name: 'p', profile: { format: 'xls' } } })).statusCode).toBe(400);

      for (const url of ['/campaigns/999999', '/campaigns/999999/report', '/campaigns/999999/matches', '/campaigns/999999/anomalies', '/campaigns/999999/transactions', '/campaigns/999999/imports', '/campaigns/999999/export?format=csv', '/runs/999999/progress']) {
        const r = await app.inject({ method: 'GET', url });
        expect(r.statusCode, url).toBe(404);
        expect(r.json().error, url).toBe('not_found');
      }
      expect((await app.inject({ method: 'POST', url: '/campaigns/999999/runs' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/campaigns/999999/relaunch' })).statusCode).toBe(404);
      // A draft campaign cannot be relaunched.
      expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/relaunch` })).statusCode).toBe(409);
    }));

  it('report of an empty campaign has matchRate 0; listings paginate campaigns and profiles', () =>
    withApp(async (app) => {
      const c = await createCampaign(app, 'empty');
      const r = await app.inject({ method: 'GET', url: `/campaigns/${c}/report` });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ imported: 0, matched: 0, unmatched: 0, proposed: 0, matchRate: 0, durationMs: null });
      for (let i = 0; i < 4; i++) await createCampaign(app, `c${i}`);
      const all = await walk(app, '/campaigns', 2);
      expect(all.length).toBe(5);
      await createProfile(app, 'p1');
      await createProfile(app, 'p2');
      expect((await app.inject({ method: 'POST', url: '/profiles', payload: { name: 'p1', profile: presets.csvFr } })).statusCode).toBe(409);
      const ps = await walk(app, '/profiles', 1);
      expect(ps.map((p) => (p as unknown as { name: string }).name)).toEqual(['p1', 'p2']);
      const empty = await app.inject({ method: 'GET', url: `/campaigns/${c}/matches` });
      expect(empty.json()).toEqual({ items: [], nextCursor: null });
    }));

  it('filters for the web UI: transactions by currency, anomalies by status (keyset walks, combined filters)', () =>
    withApp(async (app, pool) => {
      const c = await createCampaign(app, 'filters');
      const other = await createCampaign(app, 'other');
      // ledger: 6 EUR + 2 USD, bank: 4 EUR + 2 USD (interleaved), and USD rows in another campaign.
      await pool.query(
        `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
         SELECT $1, s.side, g, CASE WHEN g % 3 = 0 THEN 'USD' ELSE 'EUR' END, DATE '2026-11-01', 0
         FROM (VALUES ('ledger', 8), ('bank', 6)) s(side, n) CROSS JOIN LATERAL generate_series(1, s.n) g`,
        [c],
      );
      await pool.query(`INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket) VALUES ($1, 'bank', 1, 'USD', DATE '2026-11-01', 0)`, [other]);
      const usd = await walk(app, `/campaigns/${c}/transactions?currency=USD`, 2);
      expect(usd.length).toBe(4);
      expect(usd.every((t) => (t as unknown as { currency: string }).currency === 'USD')).toBe(true);
      expect(new Set(usd.map((t) => t.id)).size).toBe(4);
      expect((await walk(app, `/campaigns/${c}/transactions?currency=EUR&side=bank`, 3)).length).toBe(4);
      expect((await walk(app, `/campaigns/${c}/transactions?currency=USD&side=ledger&matched=false`, 1)).length).toBe(2);
      expect((await walk(app, `/campaigns/${c}/transactions?currency=CHF`, 5)).length).toBe(0);
      for (const bad of ['eur', 'EURO', 'E1R']) {
        expect((await app.inject({ method: 'GET', url: `/campaigns/${c}/transactions?currency=${bad}` })).statusCode, bad).toBe(400);
      }

      await pool.query(
        `INSERT INTO anomalies (campaign_id, type, status) SELECT $1, 'orphan_bank', CASE WHEN g % 4 = 0 THEN 'dismissed' WHEN g % 4 = 1 THEN 'accepted' ELSE 'open' END
         FROM generate_series(1, 12) g`,
        [c],
      );
      const open = await walk(app, `/campaigns/${c}/anomalies?status=open`, 2);
      expect(open.length).toBe(6);
      expect(open.every((a) => (a as unknown as { status: string }).status === 'open')).toBe(true);
      expect((await walk(app, `/campaigns/${c}/anomalies?status=dismissed&type=orphan_bank`, 2)).length).toBe(3);
      expect((await walk(app, `/campaigns/${c}/anomalies?status=open&type=duplicate`, 2)).length).toBe(0);
      expect((await walk(app, `/campaigns/${c}/anomalies`, 5)).length).toBe(12);
      expect((await app.inject({ method: 'GET', url: `/campaigns/${c}/anomalies?status=closed` })).statusCode).toBe(400);
    }));

  it('an unknown route -> 404 with the shared error shape', async () => {
    const app = buildServer({ pool: {} as Pool, uploadDir: tmpdir() });
    try {
      const r = await app.inject({ method: 'GET', url: '/nope?x=1' });
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual({ error: 'not_found', message: 'route GET /nope not found' });
      expect((await app.inject({ method: 'DELETE', url: '/campaigns/1' })).json().error).toBe('not_found');
    } finally {
      await app.close();
    }
  });

  it('an unexpected error -> 500 with a generic body (no message, stack or SQL)', async () => {
    const pool = { query: async () => Promise.reject(new Error('syntax error near SELECT secret_column')) } as unknown as Pool;
    const app = buildServer({ pool, uploadDir: tmpdir() });
    try {
      const r = await app.inject({ method: 'GET', url: '/campaigns/1/report' });
      expect(r.statusCode).toBe(500);
      expect(r.json()).toEqual({ error: 'internal_error', message: 'internal server error' });
    } finally {
      await app.close();
    }
  });

  it('OpenAPI is served at /docs/json and lists the routes', () =>
    withApp(async (app) => {
      const r = await app.inject({ method: 'GET', url: '/docs/json' });
      expect(r.statusCode).toBe(200);
      const doc = r.json();
      expect(doc.openapi).toMatch(/^3\./);
      for (const p of ['/profiles', '/campaigns/{id}/imports', '/runs/{id}/progress', '/matches/{id}/validate', '/campaigns/{id}/export']) {
        expect(Object.keys(doc.paths), p).toContain(p);
      }
      expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBeLessThan(400);
    }));
});

describe('uploads', () => {
  const csv = 'id;amount;currency;date;reference;counterparty;label\nL1;10,00;EUR;01.02.2025;R1;acme;x\n';

  it('a hostile filename never reaches the path: the file is stored under uploadDir with a generated name', () =>
    withApp(async (app, pool, uploadDir) => {
      const p = await createProfile(app);
      const c = await createCampaign(app);
      const r = await upload(app, c, 'ledger', p, '../../etc/passwd', csv);
      expect(r.statusCode).toBe(201);
      // Defence in depth: the multipart parser already keeps only the base name; we never use it in a path anyway.
      expect(r.json().originalName).toBe('passwd');
      const { rows } = await pool.query('SELECT file_path, original_name FROM imports WHERE id = $1', [r.json().id]);
      expect(dirname(rows[0].file_path)).toBe(uploadDir);
      expect(rows[0].file_path).not.toContain('passwd');
      expect(await readFile(rows[0].file_path, 'utf8')).toBe(csv);
      expect(r.json()).not.toHaveProperty('filePath');
      const job = await pool.query(`SELECT kind, params, run_id FROM jobs`);
      expect(job.rows).toEqual([{ kind: 'import', params: { importId: r.json().id }, run_id: null }]);
    }));

  it('invalid side -> 400, unknown campaign -> 404, unknown profile -> 400, missing file -> 400; nothing is left on disk', () =>
    withApp(async (app, _pool, uploadDir) => {
      const p = await createProfile(app);
      const c = await createCampaign(app);
      expect((await upload(app, c, 'both', p, 'a.csv', csv)).statusCode).toBe(400);
      expect((await upload(app, '999999', 'ledger', p, 'a.csv', csv)).statusCode).toBe(404);
      expect((await upload(app, c, 'ledger', '999999', 'a.csv', csv)).statusCode).toBe(400);
      const noFile = await app.inject({
        method: 'POST',
        url: `/campaigns/${c}/imports?side=ledger&profileId=${p}`,
        payload: '------b--\r\n',
        headers: { 'content-type': 'multipart/form-data; boundary=----b' },
      });
      expect(noFile.statusCode).toBe(400);
      expect(await readdir(uploadDir).catch(() => [])).toEqual([]);
    }));

  it('a file over the size limit -> 413 and the partial file is removed', () =>
    withApp(
      async (app, pool, uploadDir) => {
        const p = await createProfile(app);
        const c = await createCampaign(app);
        const r = await upload(app, c, 'ledger', p, 'big.csv', 'x'.repeat(10_000));
        expect(r.statusCode).toBe(413);
        expect(await readdir(uploadDir)).toEqual([]);
        expect((await pool.query('SELECT count(*)::int AS n FROM imports')).rows[0].n).toBe(0);
      },
      { maxUploadBytes: 1000 },
    ));
});

describe('runs progress (SSE)', () => {
  async function readyCampaignWithRows(app: FastifyInstance, pool: Pool): Promise<string> {
    const c = await createCampaign(app, 'sse');
    await pool.query(
      `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, reference_norm, bucket)
       VALUES ($1, 'ledger', 100, 'EUR', '2025-01-10', 'R', 0), ($1, 'bank', 100, 'EUR', '2025-01-10', 'R', 0),
              ($1, 'ledger', 300, 'EUR', '2025-02-10', 'Q', 1)`,
      [c],
    );
    await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [c]);
    return c;
  }

  it('emits progress events until the run is terminal, then closes the stream', () =>
    withApp(async (app, pool) => {
      const c = await readyCampaignWithRows(app, pool);
      const runId: string = (await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).json().runId;
      await app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = app.server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/runs/${runId}/progress`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
      expect(res.headers.get('cache-control')).toMatch(/no-cache/);
      expect(res.headers.get('x-accel-buffering')).toBe('no');
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      let worker: Promise<void> | undefined;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value);
        worker ??= drain(pool); // start the worker once the first event arrived
      }
      await worker;
      const events = text
        .split('\n\n')
        .filter((b) => b.includes('data: '))
        .map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events[0]).toMatchObject({ runId, status: 'running' });
      expect(events[0].phases[0]).toMatchObject({ phase: 1, done: 0, failed: 0 });
      const last = events.at(-1);
      expect(last.status).toBe('completed');
      for (const ph of last.phases) expect(ph.done + ph.failed).toBe(ph.total);
    }), 60_000);

  it('a client disconnect stops polling (no further progress query) and leaks no pool client', () => {
    let polls = 0;
    return withApp(
      async (app, pool) => {
        const c = await readyCampaignWithRows(app, pool);
        const runId: string = (await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).json().runId;
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as AddressInfo;
        const ac = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/runs/${runId}/progress`, { signal: ac.signal });
        const reader = res.body!.getReader();
        await reader.read(); // first event
        await sleep(200); // a few polls (50 ms) while connected
        expect(polls).toBeGreaterThan(2);
        ac.abort();
        await sleep(100); // let the server see the close (an in-flight poll may finish)
        const after = polls;
        await sleep(400); // 8 poll periods
        expect(polls).toBe(after);
        expect(pool.waitingCount).toBe(0);
        expect(pool.idleCount).toBe(pool.totalCount);
      },
      { progressPollMs: 50, wrap: intercept((sql) => void (/FROM campaign_runs r LEFT JOIN jobs/.test(sql) && polls++)) },
    );
  }, 30_000);

  it('sends a `: ping` comment on the ping period while the run is idle', () =>
    withApp(
      async (app, pool) => {
        const c = await readyCampaignWithRows(app, pool);
        const runId: string = (await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).json().runId;
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as AddressInfo;
        const ac = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/runs/${runId}/progress`, { signal: ac.signal });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let text = '';
        while ((text.match(/: ping\n\n/g) ?? []).length < 2) text += dec.decode((await reader.read()).value);
        expect(text.startsWith('event: progress\n')).toBe(true);
        ac.abort();
      },
      { progressPingMs: 30 },
    ), 30_000);
});

describe('imports: retry and delete of a failed import', () => {
  const header = 'id;amount;currency;date;reference;counterparty;label\n';
  const ledgerCsv = `${header}L1;10,00;EUR;01.02.2025;R1;acme;x\nL2;20,00;EUR;02.02.2025;R2;acme;y\n`;
  const bankCsv = `${header}B1;10,00;EUR;01.02.2025;R1;acme;x\nB2;20,00;EUR;02.02.2025;R2;acme;y\n`;

  async function setup(app: FastifyInstance) {
    const p = await createProfile(app);
    const c = await createCampaign(app);
    const l = (await upload(app, c, 'ledger', p, 'l.csv', ledgerCsv)).json();
    const b = (await upload(app, c, 'bank', p, 'b.csv', bankCsv)).json();
    return { p, c, ledgerId: l.id as string, bankId: b.id as string };
  }
  const filePath = async (pool: Pool, id: string): Promise<string> =>
    (await pool.query('SELECT file_path FROM imports WHERE id = $1', [id])).rows[0].file_path;

  it('a failed import blocks runs; retry needs the file (file_missing), then re-queues and the run starts', () =>
    withApp(async (app, pool, uploadDir) => {
      const { c, bankId } = await setup(app);
      const stored = await filePath(pool, bankId);
      expect(dirname(stored)).toBe(uploadDir);
      await rename(stored, `${stored}.away`); // the real handler fails (file not found)
      await drain(pool);
      const imps = (await app.inject({ method: 'GET', url: `/campaigns/${c}/imports` })).json().items;
      expect(imps.map((i: { status: string }) => i.status)).toEqual(['done', 'failed']);
      const blocked = await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toBe('imports_pending');

      const missing = await app.inject({ method: 'POST', url: `/imports/${bankId}/retry` });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toMatchObject({ error: 'file_missing', code: 'FILE_MISSING' });
      await rename(`${stored}.away`, stored);
      await pool.query(`UPDATE campaigns SET status = 'running' WHERE id = $1`, [c]);
      expect((await app.inject({ method: 'POST', url: `/imports/${bankId}/retry` })).json().code).toBe('CAMPAIGN_RUNNING');
      await pool.query(`UPDATE campaigns SET status = 'draft' WHERE id = $1`, [c]);

      const retry = await app.inject({ method: 'POST', url: `/imports/${bankId}/retry` });
      expect(retry.statusCode).toBe(202);
      expect(retry.json()).toMatchObject({ id: bankId, status: 'pending' });
      const again = await app.inject({ method: 'POST', url: `/imports/${bankId}/retry` });
      expect(again.statusCode).toBe(409);
      expect(again.json().code).toBe('IMPORT_NOT_FAILED');
      await drain(pool);
      expect((await pool.query('SELECT status FROM imports WHERE id = $1', [bankId])).rows[0].status).toBe('done');
      expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).statusCode).toBe(201);
      await drain(pool);
      expect((await app.inject({ method: 'GET', url: `/campaigns/${c}/report` })).json().matched).toBe(4);
      expect((await app.inject({ method: 'POST', url: '/imports/999999/retry' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/imports/abc/retry' })).statusCode).toBe(400);
    }), 60_000);

  it('delete removes its transactions, errors, row and file; the same file can be uploaded again and the run starts', () =>
    withApp(async (app, pool, uploadDir) => {
      const { p, c, bankId } = await setup(app);
      await drain(pool);
      // Simulate a failure after some batches were committed.
      await pool.query(`UPDATE imports SET status = 'failed' WHERE id = $1`, [bankId]);
      await pool.query(`INSERT INTO import_errors (import_id, line_no, message) VALUES ($1, 9, 'bad')`, [bankId]);
      const stored = await filePath(pool, bankId);
      const txCount = async () => (await pool.query('SELECT count(*)::int AS n FROM transactions WHERE import_id = $1', [bankId])).rows[0].n;
      expect(await txCount()).toBe(2);

      // Defensive: a transaction of the import in an active match -> 409, nothing deleted.
      const m = await pool.query(`INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 1, 1, 'validated', 'one_to_one') RETURNING id`, [c]);
      await pool.query(
        `INSERT INTO match_items (match_id, transaction_id, campaign_id, side) SELECT $1, id, $2, 'bank' FROM transactions WHERE import_id = $3 LIMIT 1`,
        [m.rows[0].id, c, bankId],
      );
      const matched = await app.inject({ method: 'DELETE', url: `/imports/${bankId}` });
      expect(matched.statusCode).toBe(409);
      expect(matched.json().code).toBe('IMPORT_MATCHED');
      expect(await txCount()).toBe(2);
      await pool.query('DELETE FROM matches WHERE id = $1', [m.rows[0].id]);

      const del = await app.inject({ method: 'DELETE', url: `/imports/${bankId}` });
      expect(del.statusCode).toBe(204);
      expect(await txCount()).toBe(0);
      expect((await pool.query('SELECT count(*)::int AS n FROM import_errors WHERE import_id = $1', [bankId])).rows[0].n).toBe(0);
      expect((await pool.query('SELECT count(*)::int AS n FROM imports WHERE id = $1', [bankId])).rows[0].n).toBe(0);
      expect(await readdir(uploadDir)).not.toContain(basename(stored));
      expect((await app.inject({ method: 'DELETE', url: `/imports/${bankId}` })).statusCode).toBe(404);

      const re = await upload(app, c, 'bank', p, 'b-fixed.csv', bankCsv); // same sha256, freed
      expect(re.statusCode).toBe(201);
      expect(dirname(await filePath(pool, re.json().id))).toBe(uploadDir);
      const done = await app.inject({ method: 'DELETE', url: `/imports/${re.json().id}` });
      expect(done.statusCode).toBe(409); // pending, not failed
      expect(done.json().code).toBe('IMPORT_NOT_FAILED');
      await drain(pool);
      expect((await app.inject({ method: 'POST', url: `/campaigns/${c}/runs` })).statusCode).toBe(201);
    }), 60_000);
});

describe('read models for the web UI: import errors and failed jobs', () => {
  it('GET /imports/:id/errors lists the rejected lines; GET /runs/:id/failed-jobs lists failed jobs with their error', () =>
    withApp(async (app, pool) => {
      const p = await createProfile(app);
      const c = await createCampaign(app);
      const csv = 'id;amount;currency;date;reference;counterparty;label\nL1;10,00;EUR;01.02.2025;R1;acme;x\nL2;abc;EUR;02.02.2025;R2;acme;y\n';
      const imp = (await upload(app, c, 'ledger', p, 'l.csv', csv)).json();
      await drain(pool);
      const errs = await app.inject({ method: 'GET', url: `/imports/${imp.id}/errors` });
      expect(errs.statusCode).toBe(200);
      expect(errs.json().nextCursor).toBeNull();
      expect(errs.json().items).toHaveLength(1);
      expect(errs.json().items[0]).toMatchObject({ lineNo: '2' }); // record number, header excluded
      expect(typeof errs.json().items[0].message).toBe('string');
      expect((await app.inject({ method: 'GET', url: '/imports/999999/errors' })).statusCode).toBe(404);

      const run = await pool.query(`INSERT INTO campaign_runs (campaign_id, status) VALUES ($1, 'partial') RETURNING id`, [c]);
      const runId: string = run.rows[0].id;
      await pool.query(
        `INSERT INTO jobs (run_id, campaign_id, kind, phase, status, attempts, error) VALUES
           ($1, $2, 'pass2', 2, 'failed', 3, 'statement timeout'), ($1, $2, 'pass1', 1, 'done', 1, NULL)`,
        [runId, c],
      );
      const fj = await app.inject({ method: 'GET', url: `/runs/${runId}/failed-jobs` });
      expect(fj.statusCode).toBe(200);
      expect(fj.json()).toEqual({
        items: [{ id: expect.any(String), phase: 2, kind: 'pass2', attempts: 3, error: 'statement timeout' }],
        nextCursor: null,
      });
      expect((await app.inject({ method: 'GET', url: '/runs/999999/failed-jobs' })).statusCode).toBe(404);
    }), 60_000);
});

describe('export', () => {
  it('csvCell quotes, escapes and neutralises formulas; plain numbers stay numbers', () => {
    expect(csvCell('abc')).toBe('abc');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+1+1')).toBe("'+1+1");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('=1,2')).toBe(`"'=1,2"`);
    expect(csvCell('-1250')).toBe('-1250');
    expect(csvCell('0.95')).toBe('0.95');
    expect(csvCell('')).toBe('');
  });

  /** Streams the export over real HTTP; returns newline count, the head of the body and the peak RSS delta (MB). */
  async function streamExport(port: number, c: string, format: string) {
    if (!global.gc) throw new Error('run with --expose-gc (apps/api/vitest.config.ts): the baseline needs a forced GC');
    global.gc();
    const rss0 = process.memoryUsage().rss;
    let peak = rss0;
    const res = await fetch(`http://127.0.0.1:${port}/campaigns/${c}/export?format=${format}`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let lines = 0;
    let head = '';
    let tail = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const s = dec.decode(value, { stream: true });
      if (head.length < 2000) head += s;
      tail = (tail + s).slice(-200);
      for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) lines++;
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    return { lines, head, tail, delta: (peak - rss0) / 1024 / 1024 };
  }

  // The RSS delta does not grow with N (final fix wave, --expose-gc): once warm, 50k vs 150k gave CSV
  // 3.4 vs 0.4-2.5 MB, JSON 19.9 vs 6.5 MB, heapUsed peak delta 25-37 MB at both sizes. The first
  // multi-page export of a fresh process costs a fixed 55-100 MB of RSS (JIT, lazy route/serializer init,
  // V8 heap growing to hold one 5 000-row page), whatever N: it, not the stream, failed the 100 MB bound
  // (151 MB). Hence a warm-up export of a small 3-page campaign before measuring the 150k one.
  it('streams a 150k-match campaign as CSV and as JSON, each with an RSS delta under 100 MB', () =>
    withApp(async (app, pool) => {
      const n = 150_000;
      const c = await createCampaign(app, 'big');
      await seedMatches(pool, c, n); // first: its match and transaction ids start at 1 (asserted below)
      const small = await createCampaign(app, 'small');
      await seedMatches(pool, small, 3 * EXPORT_PAGE);
      await pool.query(`UPDATE transactions SET external_id = '=HYPERLINK("x")' WHERE campaign_id = $1 AND external_id = 'ledger-1'`, [c]);
      await app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = app.server.address() as AddressInfo;
      for (const f of ['csv', 'json']) {
        const w = await streamExport(port, small, f); // warm-up: the fixed first-request cost
        console.log(`export ${f} warm-up (${3 * EXPORT_PAGE} matches): RSS delta ${w.delta.toFixed(1)} MB`);
      }

      const csv = await streamExport(port, c, 'csv');
      console.log(`export csv ${n} matches: RSS delta ${csv.delta.toFixed(1)} MB`);
      expect(csv.lines).toBe(n + 1);
      expect(csv.head.split('\n')[1]).toMatch(/^1,auto,one_to_one,1,1,\d+,\d+,"'=HYPERLINK\(""x""\)",bank-1,EUR,50,50$/);
      expect(csv.delta).toBeLessThan(100);

      const json = await streamExport(port, c, 'json');
      console.log(`export json ${n} matches: RSS delta ${json.delta.toFixed(1)} MB`);
      expect(json.lines).toBe(n + 2); // '[', one object per line, ']'
      expect(json.head.startsWith('[\n{')).toBe(true);
      expect(JSON.parse(json.head.split('\n')[1]!.replace(/,$/, ''))).toMatchObject({ id: '1', status: 'auto' });
      expect(json.tail.endsWith('}\n]\n')).toBe(true);
      expect(json.delta).toBeLessThan(100);
    }), 300_000);

  it('refuses manual review while the campaign runs (409 campaign_running, code RUN_ACTIVE)', () =>
    withApp(async (app, pool) => {
      const c = await createCampaign(app);
      const m = (await pool.query(`INSERT INTO matches (campaign_id, pass, score, status, kind) VALUES ($1, 3, 0.8, 'proposed', 'one_to_one') RETURNING id`, [c])).rows[0].id;
      const a = (await pool.query(`INSERT INTO anomalies (campaign_id, type) VALUES ($1, 'orphan_ledger') RETURNING id`, [c])).rows[0].id;
      await pool.query(`UPDATE campaigns SET status = 'running' WHERE id = $1`, [c]);
      for (const [url, payload] of [
        [`/matches/${m}/validate`, undefined],
        [`/matches/${m}/reject`, undefined],
        [`/anomalies/${a}/resolve`, { resolution: 'accepted' }],
      ] as const) {
        const r = await app.inject({ method: 'POST', url, payload });
        expect(r.statusCode).toBe(409);
        expect(r.json()).toMatchObject({ error: 'campaign_running', code: 'RUN_ACTIVE' });
      }
    }));

  it('refuses to export a running campaign (409 campaign_running)', () =>
    withApp(async (app, pool) => {
      const c = await createCampaign(app);
      await pool.query(`UPDATE campaigns SET status = 'running' WHERE id = $1`, [c]);
      const r = await app.inject({ method: 'GET', url: `/campaigns/${c}/export?format=csv` });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('campaign_running');
    }));

  it('a query error mid-stream aborts the transfer (no clean truncated 200), CSV and JSON', () => {
    let pages = 0;
    return withApp(
      async (app, pool) => {
        const c = await createCampaign(app);
        await seedMatches(pool, c, 6000); // 2 export pages of 5 000
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as AddressInfo;
        for (const format of ['csv', 'json']) {
          pages = 0;
          const res = await fetch(`http://127.0.0.1:${port}/campaigns/${c}/export?format=${format}`);
          expect(res.status).toBe(200); // headers were sent with the first page
          await expect(res.text(), format).rejects.toThrow();
        }
      },
      {
        wrap: intercept((sql) => {
          if (/CROSS JOIN LATERAL/.test(sql) && ++pages === 2) throw new Error('connection lost');
        }),
      },
    );
  }, 60_000);
});

describe('cors', () => {
  // No database needed: the CORS plugin answers the preflight before any route handler runs.
  const origin = 'http://localhost:5173';
  const preflight = async (method: string) => {
    const app = buildServer({ pool: {} as Pool, uploadDir: join(tmpdir(), 'api-cors-unused') }, { corsOrigin: [origin] });
    try {
      return await app.inject({
        method: 'OPTIONS',
        url: '/imports/1',
        headers: { origin, 'access-control-request-method': method },
      });
    } finally {
      await app.close();
    }
  };

  it('allows the DELETE preflight from the web origin (DELETE /imports/:id)', async () => {
    const res = await preflight('DELETE');
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    const methods = String(res.headers['access-control-allow-methods']).split(',').map((m) => m.trim());
    expect(methods).toEqual(expect.arrayContaining(['GET', 'HEAD', 'POST', 'DELETE']));
    expect(methods).not.toContain('PUT');
    expect(methods).not.toContain('PATCH');
  });
});
