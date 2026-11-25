import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

const anomalies = { orphan_ledger: 0, orphan_bank: 0, duplicate: 0, amount_diff: 0, currency_diff: 0, date_gap: 0, ambiguous: 0 };

function seed() {
  on('GET', '/campaigns', {
    items: [
      { id: '7', name: 'Compte courant — octobre 2026', status: 'completed', createdAt: '2026-10-02T08:30:00.000Z' },
      { id: '8', name: 'Compte courant — novembre 2026', status: 'draft', createdAt: '2026-11-02T08:30:00.000Z' },
    ],
    nextCursor: null,
  });
  on('GET', '/campaigns/7/report', { imported: 2480, matched: 2232, unmatched: 248, proposed: 14, anomalies: { ...anomalies, orphan_bank: 120, duplicate: 3 }, matchRate: 0.9, durationMs: 72_400 });
  on('GET', '/campaigns/8/report', { imported: 0, matched: 0, unmatched: 0, proposed: 0, anomalies, matchRate: 0, durationMs: null });
}

beforeEach(resetFakeApi);
afterEach(cleanup);

describe('Rapports', () => {
  it('an empty report shows a 0 % match rate, never NaN', async () => {
    seed();
    renderAt('/rapports?campagne=8');
    const rate = await screen.findByTestId('match-rate');
    expect(rate.textContent).toMatch(/^0\s%$/);
    expect(document.body.textContent).not.toMatch(/NaN/);
    expect(screen.getByText('Aucun rapprochement terminé')).toBeTruthy();
  });

  it('shows the counters, the run duration and export links to the streamed API export', async () => {
    seed();
    renderAt('/rapports?campagne=7');
    expect((await screen.findByTestId('match-rate')).textContent).toMatch(/^90\s%$/);
    expect(screen.getByText('1 min 12 s')).toBeTruthy();
    const csv = screen.getByRole('link', { name: 'Exporter en CSV' });
    const jsonLink = screen.getByRole('link', { name: 'Exporter en JSON' });
    expect(csv.getAttribute('href')).toBe('http://api.test/campaigns/7/export?format=csv');
    expect(jsonLink.getAttribute('href')).toBe('http://api.test/campaigns/7/export?format=json');
    // One report per visit: the history does not fetch every campaign's report.
    expect(calls.filter((c) => c.endsWith('/report'))).toEqual(['GET /campaigns/7/report']);
    const history = screen.getByRole('table', { name: 'Historique des campagnes' });
    expect(within(history).getByText('Compte courant — novembre 2026')).toBeTruthy();
  });
});
