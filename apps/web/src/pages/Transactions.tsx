import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { api, type Side, type Transaction } from '@/api/client';
import { VirtualTable, type VirtualColumn } from '@/components/VirtualTable';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/shell/AppShell';
import { FolderIcon } from '@/shell/icons';
import { SIDE_LABEL, errorMessage, formatAmount, formatDay, intFmt } from './labels';

/** URL search params of the explorer (French keys, kept in the URL so a filtered view can be shared). */
export interface TransactionsSearch {
  cote?: Side;
  statut?: 'rapprochees' | 'non-rapprochees';
  devise?: string;
}

export function validateTransactionsSearch(s: Record<string, unknown>): TransactionsSearch {
  const out: TransactionsSearch = {};
  if (s.cote === 'ledger' || s.cote === 'bank') out.cote = s.cote;
  if (s.statut === 'rapprochees' || s.statut === 'non-rapprochees') out.statut = s.statut;
  if (typeof s.devise === 'string' && /^[A-Z]{3}$/.test(s.devise)) out.devise = s.devise;
  return out;
}

/** Offered currencies: the API filters on any ISO 4217 code; these are the ones French accounts mostly hold. */
const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CAD', 'JPY'];
const PAGE_SIZE = 500;

const COLUMNS: VirtualColumn<Transaction>[] = [
  // Below sm only Date, Contrepartie and Montant (with the status under the amount) fit a phone.
  { id: 'date', header: 'Date', className: 'w-28 sm:w-30', cell: (t) => <span className="tabular-nums">{formatDay(t.bookedOn)}</span> },
  { id: 'side', header: 'Côté', className: 'hidden w-34 sm:table-cell', cell: (t) => <span className="text-muted-foreground">{SIDE_LABEL[t.side]}</span> },
  { id: 'piece', header: 'Pièce', className: 'hidden w-40 sm:table-cell', cell: (t) => <span className="font-mono text-xs text-foreground">{t.externalId ?? (t.reference || '—')}</span> },
  {
    id: 'label',
    header: 'Contrepartie et libellé',
    cell: (t) => (
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-foreground">{t.counterparty || '—'}</span>
        <span className="truncate text-xs text-muted-foreground">{t.label}</span>
      </span>
    ),
  },
  {
    id: 'amount',
    header: 'Montant',
    className: 'w-28 text-right sm:w-36',
    cell: (t) => (
      <span className="flex flex-col items-end">
        <span className="font-medium tabular-nums text-foreground">{formatAmount(t.amountMinor, t.currency)}</span>
        <span className="text-xs text-muted-foreground sm:hidden">{t.matched ? 'Rapprochée' : 'Non rapprochée'}</span>
      </span>
    ),
  },
  {
    id: 'status',
    header: 'Statut',
    className: 'hidden w-36 sm:table-cell',
    cell: (t) => <Badge variant={t.matched ? 'secondary' : 'outline'}>{t.matched ? 'Rapprochée' : 'Non rapprochée'}</Badge>,
  },
];

/** Transactions explorer of one campaign: virtualised table, keyset pages loaded while scrolling, filters sent to the API. */
export function TransactionsPage() {
  const { campaignId } = useParams({ from: '/campagnes/$campaignId/transactions' });
  const search = useSearch({ from: '/campagnes/$campaignId/transactions' });
  const navigate = useNavigate({ from: '/campagnes/$campaignId/transactions' });
  const campaign = useQuery({ queryKey: ['campaign', campaignId], queryFn: () => api.getCampaign(campaignId) });

  const filters = {
    side: search.cote,
    matched: search.statut === undefined ? undefined : search.statut === 'rapprochees',
    currency: search.devise,
  };
  const q = useInfiniteQuery({
    queryKey: ['transactions', campaignId, filters],
    queryFn: ({ pageParam }) => api.listTransactions(campaignId, { ...filters, cursor: pageParam, limit: PAGE_SIZE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // A filter change keeps the current rows (dimmed) until the new first page arrives.
    placeholderData: keepPreviousData,
  });
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const { fetchNextPage, isPlaceholderData, isFetchingNextPage, isFetchNextPageError } = q;
  // After a failed "next page", scrolling no longer retries: the "Réessayer" line under the table does.
  const loadMore = useCallback(() => {
    if (!isPlaceholderData && !isFetchNextPageError) void fetchNextPage();
  }, [fetchNextPage, isPlaceholderData, isFetchNextPageError]);
  // A new filter set remounts the table, so the new results open at the top (not at the old offset).
  const tableKey = JSON.stringify(filters);

  const setFilter = (patch: Partial<TransactionsSearch>) => void navigate({ search: (s: TransactionsSearch) => ({ ...s, ...patch }) });
  const filtered = Object.values(search).some((v) => v !== undefined);
  const n = rows.length;

  return (
    <>
      <PageHeader
        title="Transactions"
        description={campaign.data ? `${campaign.data.name} : écritures du grand livre et lignes du relevé bancaire.` : 'Écritures du grand livre et lignes du relevé bancaire.'}
        actions={
          <Link to="/campagnes/$campaignId" params={{ campaignId }} className={buttonVariants({ variant: 'secondary' })}>
            Retour à la campagne
          </Link>
        }
      />
      <Card>
        <CardContent className="flex flex-col gap-4 p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <div className="flex flex-col gap-1.5 sm:w-48">
              <Label htmlFor="f-side">Côté</Label>
              <NativeSelect id="f-side" value={search.cote ?? ''} onChange={(e) => setFilter({ cote: (e.target.value || undefined) as Side | undefined })} className="text-base sm:text-sm">
                <option value="">Les deux côtés</option>
                <option value="ledger">{SIDE_LABEL.ledger}</option>
                <option value="bank">{SIDE_LABEL.bank}</option>
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5 sm:w-48">
              <Label htmlFor="f-status">Statut</Label>
              <NativeSelect
                id="f-status"
                value={search.statut ?? ''}
                onChange={(e) => setFilter({ statut: (e.target.value || undefined) as TransactionsSearch['statut'] })}
                className="text-base sm:text-sm"
              >
                <option value="">Tous les statuts</option>
                <option value="rapprochees">Rapprochées</option>
                <option value="non-rapprochees">Non rapprochées</option>
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5 sm:w-48">
              <Label htmlFor="f-currency">Devise</Label>
              <NativeSelect id="f-currency" value={search.devise ?? ''} onChange={(e) => setFilter({ devise: e.target.value || undefined })} className="text-base sm:text-sm">
                <option value="">Toutes les devises</option>
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            </div>
            {filtered && (
              <Button variant="ghost" className="h-10 self-start sm:self-auto" onClick={() => void navigate({ search: {} })}>
                Effacer les filtres
              </Button>
            )}
          </div>

          {q.isPending && <p className="py-10 text-center text-sm text-muted-foreground">Chargement des transactions…</p>}
          {q.isError && !q.data && (
            <EmptyState
              role="alert"
              title="Impossible de charger les transactions"
              description={errorMessage(q.error)}
              action={
                <Button variant="secondary" onClick={() => q.refetch()}>
                  Réessayer
                </Button>
              }
            />
          )}
          {q.data && n === 0 && (
            <EmptyState
              icon={<FolderIcon className="h-5 w-5" />}
              title={filtered ? 'Aucune transaction ne correspond à ces filtres' : 'Aucune transaction importée'}
              description={filtered ? 'Changez ou effacez les filtres.' : 'Importez le grand livre et le relevé bancaire de la campagne.'}
            />
          )}
          {q.data && n > 0 && (
            <>
              <p role="status" className="text-sm tabular-nums text-muted-foreground">
                {q.hasNextPage
                  ? `${intFmt.format(n)} lignes chargées, la suite se charge pendant le défilement`
                  : `${intFmt.format(n)} ${n > 1 ? 'lignes' : 'ligne'}, toutes chargées`}
              </p>
              <VirtualTable
                key={tableKey}
                label="Transactions de la campagne"
                data={rows}
                columns={COLUMNS}
                getRowId={(t) => t.id}
                rowHeight={52}
                hasMore={q.hasNextPage}
                loadingMore={isFetchingNextPage}
                onEndReached={loadMore}
                // 2.5rem header + 10 rows of 52 px (3.25rem) + the 1 px borders: no half row at rest.
                className={cn('h-[calc(35rem+0.125rem)] rounded-lg border border-border transition-opacity', isPlaceholderData && 'opacity-60')}
                tableClassName="sm:min-w-[56rem]"
              />
              {isFetchNextPageError && (
                <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
                  <span>Impossible de charger la suite. {errorMessage(q.error)}</span>
                  <Button variant="secondary" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                    Réessayer
                  </Button>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </>
  );
}
