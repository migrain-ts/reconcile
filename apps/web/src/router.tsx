import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, type RouterHistory, RouterProvider } from '@tanstack/react-router';
import { useState } from 'react';
import { AnomaliesPage, CampaignsPage, OverviewPage, ReportsPage, SourcesPage } from './pages/pages';
import { AppShell } from './shell/AppShell';

const rootRoute = createRootRoute({ component: AppShell });

const getParentRoute = () => rootRoute;

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute, path: '/', component: OverviewPage }),
  createRoute({ getParentRoute, path: '/sources', component: SourcesPage }),
  createRoute({ getParentRoute, path: '/campagnes', component: CampaignsPage }),
  createRoute({ getParentRoute, path: '/anomalies', component: AnomaliesPage }),
  createRoute({ getParentRoute, path: '/rapports', component: ReportsPage }),
]);

/** Code-based route tree; `history` is injected by tests (memory history). */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, history });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: AppRouter;
  }
}

export function App({ router }: { router: AppRouter }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } }));
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
