import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEventSource, calls, on, resetFakeApi } from '@/test/fakeApi';
import { renderAt } from '@/test/render';

vi.mock('@/api/client', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/api/client')>();
  const f = await import('@/test/fakeApi');
  return {
    ...m,
    api: m.createApiClient({ baseUrl: 'http://api.test', fetch: f.fakeFetch, EventSource: f.FakeEventSource as unknown as typeof EventSource }),
  };
});

const report = (imported: number, matched: number) => ({
  imported,
  matched,
  unmatched: imported - matched,
  proposed: 0,
  anomalies: { orphan_ledger: 0, orphan_bank: 0, duplicate: 0, amount_diff: 0, currency_diff: 0, date_gap: 0, ambiguous: 0 },
  matchRate: imported === 0 ? 0 : matched / imported,
  durationMs: null,
});

const campaign = (status: string, latestRun: { id: string; status: string } | null) => ({
  id: '7',
  name: 'Compte courant Crédit Agricole — novembre 2026',
  status,
  createdAt: '2026-11-02T08:30:00.000Z',
  ruleSet: null,
  latestRun,
});

// 10 jobs, 4 done; phases 1-2 finished, phase 3 in progress -> phase 3/6, 40 %.
const progress = (failedPhase2 = 0) => ({
  runId: '42',
  status: 'running',
  phases: [
    { phase: 1, kind: 'pass1', done: 2, total: 2, failed: 0 },
    { phase: 2, kind: 'pass2', done: 1 - failedPhase2, total: 1, failed: failedPhase2 },
    { phase: 3, kind: 'pass2', done: 1, total: 3, failed: 0 },
    { phase: 4, kind: 'pass3', done: 0, total: 2, failed: 0 },
    { phase: 5, kind: 'pass3', done: 0, total: 1, failed: 0 },
    { phase: 6, kind: 'finalize', done: 0, total: 1, failed: 0 },
  ],
});

async function openStream(): Promise<FakeEventSource> {
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  return FakeEventSource.instances[0]!;
}

beforeEach(resetFakeApi);
afterEach(cleanup);

describe('CampaignDetail', () => {
  it('renders the live progress received from the EventSource: phase 3/6, 40 % of jobs', async () => {
    on('GET', '/campaigns/7', campaign('running', { id: '42', status: 'running' }));
    on('GET', '/campaigns/7/report', report(1240, 0));
    renderAt('/campagnes/7');
    const es = await openStream();
    expect(es.url).toBe('http://api.test/runs/42/progress');
    es.emit('progress', progress());
    expect(await screen.findByText(/Phase 3\/6/)).toBeTruthy();
    expect(screen.getByText(/40\s%/)).toBeTruthy();
    // one bar per phase
    expect(screen.getAllByRole('progressbar').length).toBeGreaterThanOrEqual(6);
  });

  it('shows failed jobs with their error message', async () => {
    on('GET', '/campaigns/7', campaign('running', { id: '42', status: 'running' }));
    on('GET', '/campaigns/7/report', report(1240, 0));
    on('GET', '/runs/42/failed-jobs', {
      items: [{ id: '913', phase: 2, kind: 'pass2', attempts: 3, error: 'canceling statement due to statement timeout' }],
      nextCursor: null,
    });
    renderAt('/campagnes/7');
    (await openStream()).emit('progress', progress(1));
    expect(await screen.findByText('canceling statement due to statement timeout')).toBeTruthy();
    expect(screen.getByText(/1 tâche en échec/)).toBeTruthy();
  });

  it('closes the EventSource on unmount', async () => {
    on('GET', '/campaigns/7', campaign('running', { id: '42', status: 'running' }));
    on('GET', '/campaigns/7/report', report(1240, 0));
    const view = renderAt('/campagnes/7');
    const es = await openStream();
    expect(es.closed).toBe(false);
    view.unmount();
    expect(es.closed).toBe(true);
  });

  it('closes the stream itself once the run is terminal (no automatic reconnection)', async () => {
    on('GET', '/campaigns/7', campaign('running', { id: '42', status: 'running' }));
    on('GET', '/campaigns/7/report', report(1240, 1100));
    renderAt('/campagnes/7');
    const es = await openStream();
    es.emit('progress', { ...progress(), status: 'completed' });
    expect(es.closed).toBe(true);
  });

  it('a campaign without transactions shows readable empty states, never "NaN %"', async () => {
    on('GET', '/campaigns/7', campaign('draft', null));
    on('GET', '/campaigns/7/report', report(0, 0));
    renderAt('/campagnes/7');
    expect(await screen.findByText('Aucune transaction importée')).toBeTruthy();
    expect(screen.getByText('Aucun rapprochement lancé')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/NaN/);
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it('the start button starts a run and follows its progress', async () => {
    let started = false;
    on('GET', '/campaigns/7', () =>
      new Response(JSON.stringify(campaign(started ? 'running' : 'ready', started ? { id: '43', status: 'queued' } : null)), { status: 200 }),
    );
    on('GET', '/campaigns/7/report', report(2480, 0));
    on('POST', '/campaigns/7/runs', () => {
      started = true;
      return new Response(JSON.stringify({ runId: '43' }), { status: 201 });
    });
    renderAt('/campagnes/7');
    fireEvent.click(await screen.findByRole('button', { name: 'Lancer le rapprochement' }));
    await waitFor(() => expect(calls).toContain('POST /campaigns/7/runs'));
    const es = await openStream();
    expect(es.url).toBe('http://api.test/runs/43/progress');
  });

  it('a finished campaign offers to relaunch and shows a refused action as a readable message', async () => {
    on('GET', '/campaigns/7', campaign('completed', { id: '42', status: 'completed' }));
    on('GET', '/campaigns/7/report', report(1240, 1116));
    on('POST', '/campaigns/7/relaunch', { error: 'conflict', code: 'RUN_ALREADY_ACTIVE', message: 'campaign 7 already has an active run' }, 409);
    renderAt('/campagnes/7');
    expect(await screen.findByText(/90\s%/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Relancer le rapprochement' }));
    expect(await screen.findByText('Un rapprochement est déjà en cours pour cette campagne.')).toBeTruthy();
  });
  it('shows that live tracking was interrupted on an EventSource error, and clears it on the next event', async () => {
    on('GET', '/campaigns/7', campaign('running', { id: '42', status: 'running' }));
    on('GET', '/campaigns/7/report', report(1240, 0));
    renderAt('/campagnes/7');
    const es = await openStream();
    es.emit('progress', progress());
    es.emit('error', null);
    expect(await screen.findByText('Suivi interrompu, nouvelle tentative…')).toBeTruthy();
    es.emit('progress', progress());
    await waitFor(() => expect(screen.queryByText('Suivi interrompu, nouvelle tentative…')).toBeNull());
  });

  it('keeps Relancer disabled until the campaign refetch settles (no double relaunch)', async () => {
    let gets = 0;
    let release!: () => void;
    const settled = new Promise<void>((r) => (release = r));
    on('GET', '/campaigns/7', async () => {
      gets++;
      if (gets > 1) await settled;
      return new Response(JSON.stringify(campaign('completed', { id: '42', status: 'completed' })), { status: 200 });
    });
    on('GET', '/campaigns/7/report', report(1240, 1116));
    on('POST', '/campaigns/7/relaunch', { runId: '43' }, 201);
    renderAt('/campagnes/7');
    const button = await screen.findByRole('button', { name: 'Relancer le rapprochement' });
    fireEvent.click(button);
    await waitFor(() => expect(gets).toBe(2));
    fireEvent.click(button);
    expect(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(calls.filter((c) => c === 'POST /campaigns/7/relaunch')).toHaveLength(1);
    release();
    await waitFor(() => expect(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true').toBe(false));
  });
});
