import { createMemoryHistory } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App, createAppRouter } from '../router';

afterEach(cleanup);

describe('AppShell', () => {
  it('renders the five navigation entries in French, the current one marked', async () => {
    render(<App router={createAppRouter(createMemoryHistory({ initialEntries: ['/campagnes'] }))} />);
    const nav = await screen.findByRole('navigation', { name: 'Navigation principale' });
    const links = nav.querySelectorAll('a');
    expect([...links].map((a) => a.textContent)).toEqual([
      'Vue globale',
      'Sources & imports',
      'Campagnes',
      'Anomalies',
      'Rapports',
    ]);
    const current = [...links].filter((a) => a.getAttribute('aria-current') === 'page');
    expect(current.map((a) => a.textContent)).toEqual(['Campagnes']);
    expect(await screen.findByRole('heading', { level: 1, name: 'Campagnes' })).toBeTruthy();
  });
});
