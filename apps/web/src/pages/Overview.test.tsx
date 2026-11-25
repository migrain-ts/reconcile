import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

const report = (imported: number, matched: number) => ({
  imported,
  matched,
  unmatched: imported - matched,
  proposed: 0,
  anomalies: {},
  matchRate: imported === 0 ? 0 : matched / imported,
  durationMs: null,
});

beforeEach(resetFakeApi);
afterEach(cleanup);

describe('Vue globale', () => {
  it('lists campaigns with their match rate; a campaign without transactions shows no "NaN %"', async () => {
    on('GET', '/campaigns', {
      items: [
        { id: '7', name: 'Compte courant — octobre 2026', status: 'completed', createdAt: '2026-10-02T08:30:00.000Z' },
        { id: '8', name: 'Compte courant — novembre 2026', status: 'draft', createdAt: '2026-11-02T08:30:00.000Z' },
      ],
      nextCursor: null,
    });
    on('GET', '/campaigns/7/report', report(2480, 2232));
    on('GET', '/campaigns/8/report', report(0, 0));
    renderAt('/');
    const row7 = (await screen.findByRole('link', { name: 'Compte courant — octobre 2026' })).closest('tr')!;
    expect(await within(row7 as HTMLElement).findByText(/90\s%/)).toBeTruthy();
    const row8 = screen.getByRole('link', { name: 'Compte courant — novembre 2026' }).closest('tr')!;
    expect(await within(row8 as HTMLElement).findByText('Aucune transaction')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/NaN/);
    expect(screen.getByRole('link', { name: 'Nouvelle campagne' })).toBeTruthy();
  });
});
