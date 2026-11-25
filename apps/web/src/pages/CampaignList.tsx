import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api, type Campaign } from '@/api/client';
import { FolderIcon } from '@/shell/icons';
import { dateFmt, formatRate } from './labels';

export const STATUS_LABEL: Record<string, { label: string; variant: BadgeProps['variant'] }> = {
  draft: { label: 'Brouillon', variant: 'outline' },
  ready: { label: 'Prête', variant: 'outline' },
  running: { label: 'En cours', variant: 'secondary' },
  completed: { label: 'Terminée', variant: 'secondary' },
  partial: { label: 'Partielle', variant: 'outline' },
  failed: { label: 'Échouée', variant: 'destructive' },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS_LABEL[status] ?? { label: status, variant: 'outline' as const };
  return <Badge variant={s.variant}>{s.label}</Badge>;
}

/** Match rate of one campaign (its report); "Aucune transaction" when nothing is imported. */
function MatchRateCell({ campaignId }: { campaignId: string }) {
  const q = useQuery({ queryKey: ['report', campaignId], queryFn: () => api.getReport(campaignId) });
  if (q.isPending) return <span className="text-muted-foreground">…</span>;
  if (q.isError) return <span className="text-muted-foreground">Indisponible</span>;
  const rate = formatRate(q.data.matched, q.data.imported);
  return rate ? <span className="font-medium text-foreground">{rate}</span> : <span className="text-muted-foreground">Aucune transaction</span>;
}

/** Campaigns (first 500, shared cache with Sources) and the selected one: `?campagne=` if it exists, else the first. */
export function useSelectedCampaign(requested: string | undefined) {
  const campaigns = useQuery({ queryKey: ['campaigns', { limit: 500 }], queryFn: () => api.listCampaigns({ limit: 500 }) });
  const items = campaigns.data?.items ?? [];
  const campaign = items.find((c) => c.id === requested) ?? items[0];
  return { campaigns, items, campaign };
}

/** Campaign picker of the pages scoped to one campaign (Anomalies, Rapports): label + native select. */
export function CampaignSelect({ campaigns, value, onChange }: { campaigns: Campaign[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="flex w-full max-w-md flex-col gap-1.5">
      <Label htmlFor="campaign-select">Campagne</Label>
      <NativeSelect id="campaign-select" value={value} onChange={(e) => onChange(e.target.value)} className="text-base sm:text-sm">
        {campaigns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

/** First page of campaigns (keyset, `limit`), with loading, error and empty states. */
export function CampaignList({ limit, showRate = false }: { limit: number; showRate?: boolean }) {
  const q = useQuery({ queryKey: ['campaigns', { limit }], queryFn: () => api.listCampaigns({ limit }) });

  if (q.isPending) return <p className="py-10 text-center text-sm text-muted-foreground">Chargement des campagnes…</p>;
  if (q.isError) {
    return (
      <EmptyState
        role="alert"
        title="Impossible de charger les campagnes"
        description="Vérifiez que l'API Reconcile est démarrée, puis réessayez."
        action={
          <Button variant="secondary" onClick={() => q.refetch()}>
            Réessayer
          </Button>
        }
      />
    );
  }
  if (q.data.items.length === 0) {
    return (
      <EmptyState
        icon={<FolderIcon className="h-5 w-5" />}
        title="Aucune campagne"
        description="Une campagne rapproche un grand livre et un relevé bancaire sur une période."
      />
    );
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">Campagne</TableHead>
          <TableHead scope="col" className="hidden sm:table-cell">
            Statut
          </TableHead>
          {showRate && (
            <TableHead scope="col" className="text-right">
              Rapprochées
            </TableHead>
          )}
          <TableHead scope="col" className="hidden text-right sm:table-cell">
            Créée le
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {q.data.items.map((c) => (
          <TableRow key={c.id}>
            <TableCell className="font-medium text-foreground">
              <Link to="/campagnes/$campaignId" params={{ campaignId: c.id }} className="rounded-sm hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30">
                {c.name}
              </Link>
              <span className="mt-1 block sm:hidden">
                <StatusBadge status={c.status} />
              </span>
            </TableCell>
            <TableCell className="hidden whitespace-nowrap sm:table-cell">
              <StatusBadge status={c.status} />
            </TableCell>
            {showRate && (
              <TableCell className="whitespace-nowrap text-right tabular-nums">
                <MatchRateCell campaignId={c.id} />
              </TableCell>
            )}
            <TableCell className="hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell">{dateFmt.format(new Date(c.createdAt))}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
