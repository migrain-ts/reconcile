import { describe, expect, it, vi } from 'vitest';
import { ApiError, DuplicateImport, createApiClient } from './client';

const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function setup(res: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => res);
  const api = createApiClient({ baseUrl: 'http://api.test', fetch });
  const call = () => {
    const [url, init] = fetch.mock.calls[0]!;
    return { url: new URL(String(url)), init: init ?? {} };
  };
  return { api, fetch, call };
}

describe('api client', () => {
  it('serialises cursor and limit in the query string', async () => {
    const { api, call } = setup(json(200, { items: [], nextCursor: null }));
    await api.listCampaigns({ cursor: '42', limit: 500 });
    const { url } = call();
    expect(url.origin + url.pathname).toBe('http://api.test/campaigns');
    expect(url.searchParams.get('cursor')).toBe('42');
    expect(url.searchParams.get('limit')).toBe('500');
  });

  it('omits undefined params and keeps filters next to the page params', async () => {
    const { api, call } = setup(json(200, { items: [], nextCursor: null }));
    await api.listMatches('7', { status: 'proposed', limit: 100 });
    const { url } = call();
    expect(url.pathname).toBe('/campaigns/7/matches');
    expect([...url.searchParams.keys()].sort()).toEqual(['limit', 'status']);
  });

  it('lists the rejected rows of an import and the failed jobs of a run (paged)', async () => {
    const a = setup(json(200, { items: [], nextCursor: null }));
    await a.api.listImportErrors('12', { limit: 50 });
    expect(a.call().url.pathname).toBe('/imports/12/errors');
    expect(a.call().url.searchParams.get('limit')).toBe('50');
    const b = setup(json(200, { items: [], nextCursor: null }));
    await b.api.listFailedJobs('42');
    expect(b.call().url.pathname).toBe('/runs/42/failed-jobs');
  });

  it('serialises the matched boolean filter of transactions as true/false', async () => {
    const { api, call } = setup(json(200, { items: [], nextCursor: null }));
    await api.listTransactions('7', { side: 'bank', matched: false });
    expect(call().url.search).toBe('?side=bank&matched=false');
  });

  it('keeps ids and amounts as strings', async () => {
    const tx = { id: '9007199254740993', amountMinor: '-12345678901234567' };
    const { api } = setup(json(200, { items: [tx], nextCursor: '9007199254740993' }));
    const page = await api.listTransactions('1');
    expect(page.items[0]).toMatchObject(tx);
    expect(page.nextCursor).toBe('9007199254740993');
  });

  it('turns a 409 duplicate_import upload response into DuplicateImport', async () => {
    const { api, call } = setup(
      json(409, { error: 'duplicate_import', message: 'already imported', importId: '12' }),
    );
    const err = await api
      .uploadImport('3', { side: 'bank', profileId: '5', file: new Blob(['a;b\n']), fileName: 'releve.csv' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DuplicateImport);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as DuplicateImport).importId).toBe('12');
    expect((err as DuplicateImport).status).toBe(409);
    const { url, init } = call();
    expect(url.pathname).toBe('/campaigns/3/imports');
    expect(url.search).toBe('?side=bank&profileId=5');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get('file')).toBeInstanceOf(Blob);
  });

  it('maps other error responses to ApiError with status and body', async () => {
    const body = { error: 'conflict', code: 'RUN_ALREADY_ACTIVE', message: 'run active' };
    const { api } = setup(json(409, body));
    const err = await api.startRun('3').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(DuplicateImport);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).body).toEqual(body);
    expect((err as ApiError).message).toBe('run active');
  });

  it('keeps a non-duplicate 409 on upload as a plain ApiError', async () => {
    const { api } = setup(json(409, { error: 'conflict', message: 'campaign 3 is running' }));
    const err = await api
      .uploadImport('3', { side: 'ledger', profileId: '5', file: new Blob(['x']) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(DuplicateImport);
  });

  it('keeps a non-JSON error body as text', async () => {
    const { api } = setup(new Response('Bad Gateway', { status: 502 }));
    const err = (await api.getReport('1').catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(502);
    expect(err.body).toBe('Bad Gateway');
  });

  it('sends JSON bodies for review actions and resolves 204 to undefined', async () => {
    const { api, call } = setup(json(200, { id: '4', status: 'dismissed' }));
    await api.resolveAnomaly('4', { resolution: 'dismissed', note: 'frais bancaires' });
    const { url, init } = call();
    expect(url.pathname).toBe('/anomalies/4/resolve');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ resolution: 'dismissed', note: 'frais bancaires' });

    const del = setup(json(204, null));
    await expect(del.api.deleteImport('8')).resolves.toBeUndefined();
    expect(del.call().init.method).toBe('DELETE');
  });

  it('getProgress opens an EventSource on /runs/:id/progress', () => {
    const created: string[] = [];
    class FakeEventSource {
      constructor(readonly url: string) {
        created.push(url);
      }
    }
    const api = createApiClient({
      baseUrl: 'http://api.test/',
      fetch: vi.fn(),
      EventSource: FakeEventSource as unknown as typeof EventSource,
    });
    const es = api.getProgress('77');
    expect(es).toBeInstanceOf(FakeEventSource);
    expect(created).toEqual(['http://api.test/runs/77/progress']);
  });

  it('builds the export URL', () => {
    const api = createApiClient({ baseUrl: 'http://api.test', fetch: vi.fn() });
    expect(api.exportUrl('5')).toBe('http://api.test/campaigns/5/export?format=csv');
    expect(api.exportUrl('5', 'json')).toBe('http://api.test/campaigns/5/export?format=json');
  });
});
