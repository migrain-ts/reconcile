import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { defaultRuleSet } from '@reconcile/core/rules';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, json, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

beforeEach(resetFakeApi);
afterEach(cleanup);

describe('CampaignNew', () => {
  it('an invalid rule set (dateWindowDays: 15) shows an error message and blocks the submit', async () => {
    renderAt('/campagnes/nouvelle');
    fireEvent.change(await screen.findByLabelText('Nom de la campagne'), { target: { value: 'Compte courant — novembre 2026' } });
    const field = screen.getByLabelText('Fenêtre de dates, passe approchée (jours)');
    fireEvent.change(field, { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer la campagne' }));
    expect(await screen.findByText('14 jours au maximum.')).toBeTruthy();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/Corrigez 1 champ/);
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('weights that do not sum to 1 are refused with a readable message', async () => {
    renderAt('/campagnes/nouvelle');
    fireEvent.change(await screen.findByLabelText('Nom de la campagne'), { target: { value: 'Compte courant — novembre 2026' } });
    fireEvent.change(screen.getByLabelText('Poids du montant'), { target: { value: '0,5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer la campagne' }));
    expect(await screen.findByText(/La somme des poids doit valoir 1/)).toBeTruthy();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('a valid form creates the campaign with the rule set and opens it', async () => {
    let sent: unknown;
    on('POST', '/campaigns', async (_u: URL, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return json(201, { id: '8', name: 'Compte courant — novembre 2026', status: 'draft', createdAt: '2026-11-25T09:00:00.000Z' });
    });
    on('GET', '/campaigns/8', { id: '8', name: 'Compte courant — novembre 2026', status: 'draft', createdAt: '2026-11-25T09:00:00.000Z', ruleSet: defaultRuleSet, latestRun: null });
    on('GET', '/campaigns/8/report', { imported: 0, matched: 0, unmatched: 0, proposed: 0, anomalies: {}, matchRate: 0, durationMs: null });
    renderAt('/campagnes/nouvelle');
    fireEvent.change(await screen.findByLabelText('Nom de la campagne'), { target: { value: '  Compte courant — novembre 2026 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Créer la campagne' }));
    await waitFor(() => expect(sent).toEqual({ name: 'Compte courant — novembre 2026', ruleSet: defaultRuleSet }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Compte courant — novembre 2026' })).toBeTruthy();
  });

  it('an empty name is refused', async () => {
    renderAt('/campagnes/nouvelle');
    fireEvent.click(await screen.findByRole('button', { name: 'Créer la campagne' }));
    expect(await screen.findByText('Donnez un nom à la campagne.')).toBeTruthy();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });
});
