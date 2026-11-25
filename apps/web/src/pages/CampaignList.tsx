import { useQuery } from '@tanstack/react-query';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api } from '@/api/client';
import { FolderIcon } from '@/shell/icons';

export const STATUS_LABEL: Record<string, { label: string; variant: BadgeProps['variant'] }> = {
  draft: { label: 'Brouillon', variant: 'outline' },
  ready: { label: 'Prête', variant: 'outline' },
  running: { label: 'En cours', variant: 'secondary' },
  completed: { label: 'Terminée', variant: 'secondary' },
  partial: { label: 'Partielle', variant: 'outline' },
  failed: { label: 'Échouée', variant: 'destructive' },
};

const dateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' });

/** First page of campaigns (keyset, `limit`), with loading, error and empty states. */
export function CampaignList({ limit }: { limit: number }) {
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
          <TableHead scope="col">Statut</TableHead>
          <TableHead scope="col" className="hidden text-right sm:table-cell">
            Créée le
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {q.data.items.map((c) => {
          const s = STATUS_LABEL[c.status] ?? { label: c.status, variant: 'outline' as const };
          return (
            <TableRow key={c.id}>
              <TableCell className="font-medium text-foreground">{c.name}</TableCell>
              <TableCell className="whitespace-nowrap">
                <Badge variant={s.variant}>{s.label}</Badge>
              </TableCell>
              <TableCell className="hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell">{dateFmt.format(new Date(c.createdAt))}</TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
