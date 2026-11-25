import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, type RouterHistory, RouterProvider } from '@tanstack/react-router';
import { useState } from 'react';
import { CampaignDetailPage } from './pages/CampaignDetail';
import { CampaignNewPage } from './pages/CampaignNew';
import { OverviewPage } from './pages/Overview';
import { SourcesPage } from './pages/Sources';
import { AnomaliesPage, CampaignsPage, ReportsPage } from './pages/pages';
import { AppShell } from './shell/AppShell';

const rootRoute = createRootRoute({ component: AppShell });

const getParentRoute = () => rootRoute;

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute, path: '/', component: OverviewPage }),
  createRoute({
    getParentRoute,
    path: '/sources',
    component: SourcesPage,
    // ?campagne=<id>: the campaign whose imports are shown (search params may parse numbers).
    validateSearch: (s: Record<string, unknown>): { campagne?: string } => (s.campagne === undefined ? {} : { campagne: String(s.campagne) }),
  }),
  createRoute({ getParentRoute, path: '/campagnes', component: CampaignsPage }),
  createRoute({ getParentRoute, path: '/campagnes/nouvelle', component: CampaignNewPage }),
  createRoute({ getParentRoute, path: '/campagnes/$campaignId', component: CampaignDetailPage }),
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
