import { Link, Outlet, useLocation } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Sidebar, SidebarContent, SidebarHeader, sidebarItemClassName } from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';
import { ChartBarIcon, DashboardIcon, FileUploadIcon, FolderIcon, WarningIcon } from './icons';

export const NAV = [
  { to: '/', label: 'Vue globale', icon: DashboardIcon },
  { to: '/sources', label: 'Sources & imports', icon: FileUploadIcon },
  { to: '/campagnes', label: 'Campagnes', icon: FolderIcon },
  { to: '/anomalies', label: 'Anomalies', icon: WarningIcon },
  { to: '/rapports', label: 'Rapports', icon: ChartBarIcon },
] as const;

const isActive = (pathname: string, to: string) => (to === '/' ? pathname === '/' : pathname === to || pathname.startsWith(`${to}/`));

/** Application frame: sidebar navigation (top bar under md) + the routed page. */
export function AppShell() {
  const pathname = useLocation({ select: (l) => l.pathname });
  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <a
        href="#contenu"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:text-sm focus:shadow-[var(--shadow-popover)]"
      >
        Aller au contenu
      </a>
      <Sidebar className="h-auto w-full shrink-0 border-r-0 border-b md:sticky md:top-0 md:h-screen md:w-60 md:border-r md:border-b-0">
        <SidebarHeader className="px-5">
          <span className="text-base font-semibold tracking-tight text-foreground">Reconcile</span>
        </SidebarHeader>
        <SidebarContent className="px-2 py-3 md:p-3">
          <nav aria-label="Navigation principale">
            <ul className="flex flex-row flex-wrap gap-1 md:flex-col">
              {NAV.map(({ to, label, icon: Icon }) => (
                <li key={to}>
                  <Link
                    to={to}
                    activeOptions={{ exact: to === '/' }}
                    className={cn(
                      sidebarItemClassName(isActive(pathname, to)),
                      'min-h-11 w-auto md:min-h-0 md:w-full',
                      'focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30',
                    )}
                  >
                    <span className="flex w-4 shrink-0 justify-center [&>svg]:h-4 [&>svg]:w-4">
                      <Icon />
                    </span>
                    <span className="truncate">{label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </SidebarContent>
      </Sidebar>
      <main id="contenu" tabIndex={-1} className="min-w-0 flex-1 px-4 py-6 focus:outline-none md:px-6 md:py-10">
        <div className="mx-auto w-full max-w-[75rem]">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

/** Page header: app-scale title, one supporting line, optional actions on the right. */
export function PageHeader({ title, description, actions }: { title: string; description: string; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {actions && <div className="flex shrink-0 gap-2">{actions}</div>}
    </header>
  );
}
