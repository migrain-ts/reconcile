import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { api, type AnomalyType, type Campaign } from '@/api/client';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/shell/AppShell';
import { ChartBarIcon } from '@/shell/icons';
import { CampaignSelect, StatusBadge, useSelectedCampaign } from './CampaignList';
import { ANOMALY_LABEL, dateFmt, errorMessage, formatDuration, formatPercent, intFmt } from './labels';

const h2 = 'text-base font-semibold leading-none tracking-tight text-foreground';

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums tracking-tight text-foreground">{value}</dd>
      {note && <dd className="text-sm text-muted-foreground">{note}</dd>}
    </div>
  );
}

/**
 * Report of the selected campaign: one live `GET /campaigns/:id/report` per visit (30 s staleTime,
 * cache shared with the overview and the detail page), never one per campaign of the history.
 */
function ReportCard({ campaign }: { campaign: Campaign }) {
  const q = useQuery({ queryKey: ['report', campaign.id], queryFn: () => api.getReport(campaign.id), staleTime: 30_000 });
  const r = q.data;
  const anomalies = r ? (Object.entries(r.anomalies) as [AnomalyType, number][]).filter(([, n]) => n > 0) : [];
  const running = campaign.status === 'running';

  return (
    <Card>
      <CardHeader className="flex flex-col gap-4 p-4 pb-0 sm:flex-row sm:items-start sm:justify-between sm:p-5 sm:pb-0">
        <h2 className={h2}>{campaign.name}</h2>
        {running ? (
          <p className="text-sm text-muted-foreground">Export disponible à la fin du rapprochement.</p>
        ) : (
          <div className="flex shrink-0 gap-2">
            <a href={api.exportUrl(campaign.id, 'csv')} download className={cn(buttonVariants({ variant: 'secondary' }), 'h-11 sm:h-9')}>
              Exporter en CSV
            </a>
            <a href={api.exportUrl(campaign.id, 'json')} download className={cn(buttonVariants({ variant: 'secondary' }), 'h-11 sm:h-9')}>
              Exporter en JSON
            </a>
          </div>
        )}
      </CardHeader>
      <CardContent className="p-4 sm:p-5">
        {q.isPending && <p className="text-sm text-muted-foreground">Chargement du rapport…</p>}
        {q.isError && <p role="alert" className="text-sm text-destructive">{errorMessage(q.error)}</p>}
        {r && (
          <div className="flex flex-col gap-8">
            <div className="flex flex-col gap-1">
              <p className="text-sm text-muted-foreground">Taux de rapprochement</p>
              <p data-testid="match-rate" className="text-4xl font-semibold tabular-nums tracking-tight text-foreground">
                {formatPercent(r.matchRate)}
              </p>
              <p className="text-sm tabular-nums text-muted-foreground">
                {r.imported === 0 ? 'Aucune transaction importée' : `${intFmt.format(r.matched)} transactions rapprochées sur ${intFmt.format(r.imported)}`}
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-6 lg:grid-cols-3">
              <Stat label="Non rapprochées" value={intFmt.format(r.unmatched)} />
              <Stat label="À valider" value={intFmt.format(r.proposed)} />
              <Stat
                label="Temps d’exécution"
                value={r.durationMs === null ? '—' : formatDuration(r.durationMs)}
                note={r.durationMs === null ? 'Aucun rapprochement terminé' : undefined}
              />
            </dl>
            {anomalies.length > 0 && (
              <section aria-labelledby="anomaly-types" className="flex flex-col gap-3">
                <h3 id="anomaly-types" className="text-sm font-semibold text-foreground">
                  Anomalies
                </h3>
                <ul className="grid gap-x-8 gap-y-2 sm:grid-cols-2">
                  {anomalies.map(([type, n]) => (
                    <li key={type} className="flex items-baseline justify-between gap-4 border-b border-border/70 pb-2 text-sm">
                      <span className="text-foreground">{ANOMALY_LABEL[type]?.label ?? type}</span>
                      <span className="tabular-nums text-muted-foreground">{intFmt.format(n)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function History({ campaigns, selectedId }: { campaigns: Campaign[]; selectedId: string }) {
  return (
    <Card>
      <CardHeader className="p-4 pb-0 sm:p-5 sm:pb-0">
        <h2 id="history-title" className={h2}>
          Historique des campagnes
        </h2>
      </CardHeader>
      <CardContent className="p-4 sm:p-5">
        <Table aria-labelledby="history-title">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Campagne</TableHead>
              <TableHead scope="col" className="hidden sm:table-cell">
                Statut
              </TableHead>
              <TableHead scope="col" className="text-right">
                Créée le
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...campaigns].reverse().map((c) => (
              <TableRow key={c.id} data-state={c.id === selectedId ? 'selected' : undefined}>
                <TableCell className="font-medium text-foreground">
                  <Link
                    to="/rapports"
                    search={{ campagne: c.id }}
                    aria-current={c.id === selectedId ? 'true' : undefined}
                    className="rounded-sm hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30"
                  >
                    {c.name}
                  </Link>
                  <span className="mt-1 block sm:hidden">
                    <StatusBadge status={c.status} />
                  </span>
                </TableCell>
                <TableCell className="hidden whitespace-nowrap sm:table-cell">
                  <StatusBadge status={c.status} />
                </TableCell>
                <TableCell className="whitespace-nowrap text-right tabular-nums text-muted-foreground">{dateFmt.format(new Date(c.createdAt))}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export function ReportsPage() {
  const search = useSearch({ from: '/rapports' });
  const navigate = useNavigate({ from: '/rapports' });
  const { campaigns, items, campaign } = useSelectedCampaign(search.campagne);

  return (
    <>
      <PageHeader title="Rapports" description="Résultat et exports de chaque campagne." />
      <div className="flex flex-col gap-6">
        {campaigns.isPending && <p className="text-sm text-muted-foreground">Chargement des campagnes…</p>}
        {campaigns.isError && <EmptyState role="alert" title="Impossible de charger les campagnes" description={errorMessage(campaigns.error)} />}
        {campaigns.data && items.length === 0 && (
          <EmptyState className="min-h-96" icon={<ChartBarIcon className="h-5 w-5" />} title="Aucun rapport disponible" description="Le rapport d’une campagne est disponible dès la fin de son rapprochement." />
        )}
        {campaign && (
          <>
            <CampaignSelect campaigns={items} value={campaign.id} onChange={(id) => void navigate({ search: { campagne: id } })} />
            <ReportCard key={campaign.id} campaign={campaign} />
            <History campaigns={items} selectedId={campaign.id} />
          </>
        )}
      </div>
    </>
  );
}
