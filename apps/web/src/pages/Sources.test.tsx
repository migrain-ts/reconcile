import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return { ...m, api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch }) };
});

const profile = {
  id: '3',
  name: 'Relevé Crédit Agricole (CSV)',
  profile: { name: 'csv-fr', format: 'csv', dateFormat: 'DD.MM.YYYY', decimalSeparator: ',', signConvention: 'as-is', columns: { amount: 'amount', bookedOn: 'date' } },
  createdAt: '2026-10-28T10:00:00.000Z',
};
const imp = (id: string, over: object = {}) => ({
  id,
  campaignId: '7',
  side: 'bank',
  sha256: 'a'.repeat(64),
  status: 'done',
  rowsCommitted: '1240',
  sourceProfileId: '3',
  originalName: 'releve-ca-2026-11.csv',
  createdAt: '2026-11-03T09:12:00.000Z',
  ...over,
});

function seed(imports: object[]) {
  on('GET', '/profiles', { items: [profile], nextCursor: null });
  on('GET', '/campaigns', { items: [{ id: '7', name: 'Compte courant — novembre 2026', status: 'draft', createdAt: '2026-11-02T08:30:00.000Z' }], nextCursor: null });
  on('GET', '/campaigns/7/imports', { items: imports, nextCursor: null });
}

beforeEach(resetFakeApi);
afterEach(cleanup);

describe('Sources & imports', () => {
  it('a duplicate upload (409 duplicate_import) is told to the user in plain words', async () => {
    seed([imp('11')]);
    on('POST', '/campaigns/7/imports', { error: 'duplicate_import', message: 'this file was already imported for this campaign and side', importId: '11' }, 409);
    renderAt('/sources');
    const form = await screen.findByRole('form', { name: 'Importer un fichier' });
    await within(form).findByRole('option', { name: 'Relevé Crédit Agricole (CSV)' });
    const file = new File(['id;amount\n'], 'releve-ca-2026-11.csv', { type: 'text/csv' });
    fireEvent.change(within(form).getByLabelText('Fichier'), { target: { files: [file] } });
    fireEvent.click(within(form).getByRole('button', { name: 'Importer' }));
    await waitFor(() => expect(calls).toContain('POST /campaigns/7/imports'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Ce fichier a déjà été importé pour ce côté de la campagne \(import n° 11\)/);
  });

  it('shows the rejected rows of an import with their line number and reason', async () => {
    seed([imp('12', { status: 'failed', rowsCommitted: '800' })]);
    on('GET', '/imports/12/errors', {
      items: [{ id: '1', lineNo: '214', message: 'invalid amount "12,3,4"', raw: 'B214;12,3,4;EUR;14.11.2026;VIR 8841;Fournil Dupont;Achat farine' }],
      nextCursor: null,
    });
    renderAt('/sources');
    fireEvent.click(await screen.findByRole('button', { name: 'Voir les lignes rejetées' }));
    const table = await screen.findByRole('table', { name: 'Lignes rejetées de releve-ca-2026-11.csv' });
    expect(within(table).getByText('214')).toBeTruthy();
    expect(within(table).getByText('invalid amount "12,3,4"')).toBeTruthy();
  });

  it('a failed import can be retried and deleted', async () => {
    seed([imp('12', { status: 'failed', rowsCommitted: '800' })]);
    on('POST', '/imports/12/retry', imp('12', { status: 'pending' }), 202);
    on('DELETE', '/imports/12', undefined, 204);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderAt('/sources');
    fireEvent.click(await screen.findByRole('button', { name: 'Réessayer' }));
    await waitFor(() => expect(calls).toContain('POST /imports/12/retry'));
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer' }));
    await waitFor(() => expect(calls).toContain('DELETE /imports/12'));
  });

  it('lists the source profiles', async () => {
    seed([]);
    renderAt('/sources');
    const table = await screen.findByRole('table', { name: 'Profils de source' });
    expect(await within(table).findByText('Relevé Crédit Agricole (CSV)')).toBeTruthy();
    expect(screen.getByText('Aucun fichier importé dans cette campagne')).toBeTruthy();
  });
  it('clears a previous retry error before deleting the import', async () => {
    seed([imp('12', { status: 'failed', rowsCommitted: '800' })]);
    on('POST', '/imports/12/retry', { error: 'file_missing', code: 'FILE_MISSING', message: 'gone' }, 409);
    on('DELETE', '/imports/12', undefined, 204);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderAt('/sources');
    fireEvent.click(await screen.findByRole('button', { name: 'Réessayer' }));
    expect(await screen.findByText(/Le fichier d’origine n’est plus disponible/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer' }));
    await waitFor(() => expect(calls).toContain('DELETE /imports/12'));
    await waitFor(() => expect(screen.queryByText(/Le fichier d’origine n’est plus disponible/)).toBeNull());
  });
});
