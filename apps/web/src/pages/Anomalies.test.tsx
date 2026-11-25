import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, json, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

const item = (transactionId: string, side: 'ledger' | 'bank', amountMinor: string, bookedOn: string, externalId: string) => ({
  transactionId,
  side,
  active: true,
  externalId,
  amountMinor,
  currency: 'EUR',
  bookedOn,
});
const match = (id: string, ledger: ReturnType<typeof item>, bank: ReturnType<typeof item>, score = 0.78) => ({
  id,
  status: 'proposed',
  kind: 'one_to_one',
  pass: 3,
  score,
  runId: '42',
  createdAt: '2026-11-20T09:00:00.000Z',
  items: [ledger, bank],
});
const MATCHES = [
  match('101', item('5001', 'ledger', '-128450', '2026-11-04', 'FAC-2026-0412'), item('9001', 'bank', '-128450', '2026-11-06', 'VIR SEPA FOURNIL DUPONT')),
  match('102', item('5002', 'ledger', '-4990', '2026-11-12', 'FAC-2026-0431'), item('9002', 'bank', '-5000', '2026-11-12', 'PRLV ORANGE'), 0.72),
];
const anomaly = (id: string, type: string, transactionIds: string[]) => ({
  id,
  type,
  status: 'open',
  runId: '42',
  transactionIds,
  details: {},
  note: null,
  resolvedAt: null,
  createdAt: '2026-11-20T09:00:00.000Z',
});

/** Last query string seen per path (to check the filters the page sends). */
const queries = new Map<string, URLSearchParams>();

function seed({ matches = MATCHES, anomalies = [anomaly('301', 'orphan_bank', ['9100']), anomaly('302', 'duplicate', ['5100'])] } = {}) {
  on('GET', '/campaigns', { items: [{ id: '7', name: 'Compte courant — novembre 2026', status: 'completed', createdAt: '2026-11-02T08:30:00.000Z' }], nextCursor: null });
  on('GET', '/campaigns/7/matches', (url: URL) => {
    queries.set('matches', url.searchParams);
    return json(200, { items: matches, nextCursor: null });
  });
  on('GET', '/campaigns/7/anomalies', (url: URL) => {
    queries.set('anomalies', url.searchParams);
    return json(200, { items: anomalies, nextCursor: null });
  });
}

const matchList = () => screen.findByRole('list', { name: 'Rapprochements à valider' });
const anomalyList = () => screen.findByRole('list', { name: 'Anomalies ouvertes' });
const rowOf = async (list: HTMLElement, id: string) => {
  await waitFor(() => expect(list.querySelector(`[data-row-id="${id}"]`)).not.toBeNull());
  return list.querySelector(`[data-row-id="${id}"]`) as HTMLElement;
};

beforeEach(() => {
  resetFakeApi();
  queries.clear();
});
afterEach(cleanup);

describe('Anomalies : file de revue', () => {
  it('validating a match calls POST /matches/:id/validate and removes the row from the queue', async () => {
    seed();
    on('POST', '/matches/101/validate', { id: '101', status: 'validated' });
    renderAt('/anomalies');
    const list = await matchList();
    const row = await rowOf(list, '101');
    expect(queries.get('matches')?.get('status')).toBe('proposed');
    expect(queries.get('anomalies')?.get('status')).toBe('open');
    fireEvent.click(within(row).getByRole('button', { name: 'Valider' }));
    await waitFor(() => expect(calls).toContain('POST /matches/101/validate'));
    await waitFor(() => expect(list.querySelector('[data-row-id="101"]')).toBeNull());
    expect(list.querySelector('[data-row-id="102"]')).not.toBeNull();
  });

  it('keyboard: j moves to the next row and v validates the focused row', async () => {
    seed();
    on('POST', '/matches/102/validate', { id: '102', status: 'validated' });
    renderAt('/anomalies');
    const list = await matchList();
    const first = await rowOf(list, '101');
    first.focus();
    fireEvent.keyDown(first, { key: 'j' });
    const second = await rowOf(list, '102');
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'v' });
    await waitFor(() => expect(calls).toContain('POST /matches/102/validate'));
    expect(calls).not.toContain('POST /matches/101/validate');
    await waitFor(() => expect(list.querySelector('[data-row-id="102"]')).toBeNull());
    // Focus stays in the queue, on the remaining row.
    await waitFor(() => expect(document.activeElement).toBe(list.querySelector('[data-row-id="101"]')));
  });

  it('rejecting a match calls POST /matches/:id/reject (button and r key)', async () => {
    seed();
    on('POST', '/matches/101/reject', { id: '101', status: 'rejected' });
    on('POST', '/matches/102/reject', { id: '102', status: 'rejected' });
    renderAt('/anomalies');
    const list = await matchList();
    fireEvent.click(within(await rowOf(list, '101')).getByRole('button', { name: 'Rejeter' }));
    await waitFor(() => expect(calls).toContain('POST /matches/101/reject'));
    await waitFor(() => expect(list.querySelector('[data-row-id="101"]')).toBeNull());
    const second = await rowOf(list, '102');
    second.focus();
    fireEvent.keyDown(second, { key: 'r' });
    await waitFor(() => expect(calls).toContain('POST /matches/102/reject'));
  });

  it('resolving an anomaly sends the resolution and the note; shortcuts are ignored while typing the note', async () => {
    seed();
    let body: unknown;
    on('POST', '/anomalies/301/resolve', (_u: URL, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return json(200, { id: '301', status: 'dismissed' });
    });
    renderAt('/anomalies');
    const list = await anomalyList();
    const row = await rowOf(list, '301');
    fireEvent.click(within(row).getByRole('button', { name: 'Ajouter une note' }));
    const note = within(row).getByLabelText('Note');
    for (const key of ['a', 'e', 'v', 'j']) fireEvent.keyDown(note, { key });
    fireEvent.change(note, { target: { value: 'Frais bancaires de novembre, déjà comptabilisés' } });
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(document.activeElement).toBe(note);
    fireEvent.click(within(row).getByRole('button', { name: 'Écarter' }));
    await waitFor(() => expect(body).toEqual({ resolution: 'dismissed', note: 'Frais bancaires de novembre, déjà comptabilisés' }));
    await waitFor(() => expect(list.querySelector('[data-row-id="301"]')).toBeNull());
  });

  it('the a key accepts the focused anomaly (no note)', async () => {
    seed();
    let body: unknown;
    on('POST', '/anomalies/302/resolve', (_u: URL, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return json(200, { id: '302', status: 'accepted' });
    });
    renderAt('/anomalies');
    const list = await anomalyList();
    const row = await rowOf(list, '302');
    row.focus();
    fireEvent.keyDown(row, { key: 'a' });
    await waitFor(() => expect(body).toEqual({ resolution: 'accepted' }));
    await waitFor(() => expect(list.querySelector('[data-row-id="302"]')).toBeNull());
  });

  it('a refused action keeps the row and says why in French', async () => {
    seed();
    on('POST', '/matches/101/validate', { error: 'conflict', code: 'MATCH_REJECTED', message: 'match 101 is rejected' }, 409);
    renderAt('/anomalies');
    const list = await matchList();
    const row = await rowOf(list, '101');
    fireEvent.click(within(row).getByRole('button', { name: 'Valider' }));
    expect((await within(row).findByRole('alert')).textContent).toMatch(/déjà été rejeté/);
    expect(list.querySelector('[data-row-id="101"]')).not.toBeNull();
  });

  it('a review refused because a run is active says the review resumes at its end', async () => {
    seed();
    on('POST', '/matches/101/reject', { error: 'campaign_running', code: 'RUN_ACTIVE', message: 'campaign 1 is running' }, 409);
    renderAt('/anomalies');
    const list = await matchList();
    const row = await rowOf(list, '101');
    fireEvent.click(within(row).getByRole('button', { name: 'Rejeter' }));
    expect((await within(row).findByRole('alert')).textContent).toBe('Une exécution est en cours : la revue reprendra à sa fin.');
    expect(list.querySelector('[data-row-id="101"]')).not.toBeNull();
  });

  it('a held key (auto-repeat) or Shift+letter decides nothing; navigation keys still work', async () => {
    seed();
    on('POST', '/matches/101/validate', { id: '101', status: 'validated' });
    renderAt('/anomalies');
    const list = await matchList();
    const first = await rowOf(list, '101');
    first.focus();
    fireEvent.keyDown(first, { key: 'v', repeat: true });
    fireEvent.keyDown(first, { key: 'V', shiftKey: true });
    fireEvent.keyDown(first, { key: 'r', repeat: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(list.querySelector('[data-row-id="101"]')).not.toBeNull();
    fireEvent.keyDown(first, { key: 'j', repeat: true });
    expect(document.activeElement).toBe(list.querySelector('[data-row-id="102"]'));
  });

  it('once every loaded row is reviewed, the next page is loaded instead of an empty queue', async () => {
    seed();
    on('GET', '/campaigns/7/matches', (url: URL) =>
      url.searchParams.get('cursor') === '101' ? json(200, { items: [MATCHES[1]], nextCursor: null }) : json(200, { items: [MATCHES[0]], nextCursor: '101' }),
    );
    on('POST', '/matches/101/validate', { id: '101', status: 'validated' });
    renderAt('/anomalies');
    const list = await matchList();
    fireEvent.click(within(await rowOf(list, '101')).getByRole('button', { name: 'Valider' }));
    expect(await screen.findByText('FAC-2026-0431')).toBeTruthy();
    expect(screen.queryByText('Aucun rapprochement à valider')).toBeNull();
    expect(calls.filter((c) => c === 'GET /campaigns/7/matches')).toHaveLength(2);
  });

  it('empty queues say there is nothing to review', async () => {
    seed({ matches: [], anomalies: [] });
    renderAt('/anomalies');
    expect(await screen.findByText('Aucun rapprochement à valider')).toBeTruthy();
    expect(await screen.findByText('Aucune anomalie ouverte')).toBeTruthy();
  });
});
