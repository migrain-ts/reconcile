import { createMemoryHistory } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { App, createAppRouter } from '../router';

/** Renders the whole app (shell + router) at `path`. */
export function renderAt(path: string) {
  return render(<App router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
}
