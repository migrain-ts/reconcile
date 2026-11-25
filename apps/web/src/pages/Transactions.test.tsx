import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualTable } from '@/components/VirtualTable';
import { json, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

const tx = (id: number, over: object = {}) => ({
  id: String(id),
  side: id % 2 ? 'ledger' : 'bank',
  externalId: `FAC-2026-${id}`,
  amountMinor: String(-1000 * id - 50),
  currency: 'EUR',
  bookedOn: '2026-11-14',
  reference: `fac 2026 ${id}`,
  counterparty: 'fournil dupont',
  label: 'achat farine',
  importId: '11',
  matched: id % 3 !== 0,
  ...over,
});

const seen: URLSearchParams[] = [];

function seed() {
  on('GET', '/campaigns/7', { id: '7', name: 'Compte courant — novembre 2026', status: 'completed', createdAt: '2026-11-02T08:30:00.000Z', ruleSet: {}, latestRun: { id: '42', status: 'completed' } });
  on('GET', '/campaigns/7/transactions', (url: URL) => {
    seen.push(url.searchParams);
    return url.searchParams.get('cursor') === '3'
      ? json(200, { items: [tx(4), tx(5)], nextCursor: null })
      : json(200, { items: [tx(1), tx(2), tx(3)], nextCursor: '3' });
  });
}

// jsdom has no layout: give every element a 1000 x 600 viewport so the virtualizer has rows to show.
const sizes = { clientHeight: 600, clientWidth: 1000 };
const saved = Object.fromEntries(Object.keys(sizes).map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)]));
beforeAll(() => {
  for (const [k, v] of Object.entries(sizes)) Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get: () => v });
});
afterAll(() => {
  for (const [k, d] of Object.entries(saved)) if (d) Object.defineProperty(HTMLElement.prototype, k, d);
});

beforeEach(() => {
  resetFakeApi();
  seen.length = 0;
});
afterEach(cleanup);

describe('VirtualTable', () => {
  it('renders fewer than 100 row nodes for 100 000 simulated rows, with table semantics', () => {
    const data = Array.from({ length: 100_000 }, (_, i) => ({ id: String(i + 1), label: `Ligne ${i + 1}` }));
    render(
      <VirtualTable
        label="Lignes simulées"
        data={data}
        columns={[
          { id: 'id', header: 'N°', className: 'w-24', cell: (r) => r.id },
          { id: 'label', header: 'Libellé', cell: (r) => r.label },
        ]}
        getRowId={(r) => r.id}
        hasMore={false}
      />,
    );
    const table = screen.getByRole('table', { name: 'Lignes simulées' });
    expect(table.getAttribute('aria-rowcount')).toBe('100001');
    const dataRows = table.querySelectorAll('tbody tr:not([aria-hidden])');
    expect(dataRows.length).toBeGreaterThan(0);
    expect(dataRows.length).toBeLessThan(100);
    // Every row node in the table, header and the two scroll spacers included.
    expect(table.querySelectorAll('tr').length).toBeLessThan(100);
    expect(dataRows[0]!.getAttribute('aria-rowindex')).toBe('2');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['N°', 'Libellé']);
  });
});

describe('Transactions', () => {
  it('loads the next keyset page (cursor) as the end of the list is reached', async () => {
    seed();
    renderAt('/campagnes/7/transactions');
    expect(await screen.findByText('FAC-2026-1')).toBeTruthy();
    expect(await screen.findByText('FAC-2026-5')).toBeTruthy();
    expect(seen.map((q) => q.get('cursor'))).toEqual([null, '3']);
    expect(await screen.findByText(/5 lignes, toutes chargées/)).toBeTruthy();
    expect(document.body.textContent).toMatch(/[-−]10,50\s€/);
  });

  it('sends the side, status and currency filters to the API and restarts from the first page', async () => {
    seed();
    renderAt('/campagnes/7/transactions?cote=bank&statut=non-rapprochees&devise=USD');
    await screen.findByText('FAC-2026-1');
    const first = seen[0]!;
    expect(first.get('side')).toBe('bank');
    expect(first.get('matched')).toBe('false');
    expect(first.get('currency')).toBe('USD');
    fireEvent.change(screen.getByLabelText('Statut'), { target: { value: 'rapprochees' } });
    await waitFor(() => expect(seen.some((q) => q.get('matched') === 'true' && q.get('cursor') === null)).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Effacer les filtres' }));
    await waitFor(() => expect(seen.some((q) => !q.has('side') && !q.has('matched') && !q.has('currency'))).toBe(true));
  });
});
