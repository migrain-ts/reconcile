import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { type Anomaly, api, type Match, type MatchItem, type Page } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/shell/AppShell';
import { FolderIcon, WarningIcon } from '@/shell/icons';
import { CampaignSelect, useSelectedCampaign } from './CampaignList';
import { ANOMALY_LABEL, MATCH_KIND_LABEL, SIDE_LABEL, dateFmt, errorMessage, formatAmount, formatDay, intFmt } from './labels';

/**
 * Review queue of one campaign: proposed matches (validate / reject) and open anomalies (accept /
 * dismiss, optional note). One click per decision; a row leaves the queue once the API confirmed it,
 * and stays with a French error message otherwise. Single-key shortcuts work only while focus is in a
 * list (WCAG 2.1.4) and never while typing in a field.
 */

const PAGE_SIZE = 50;
const h2 = 'text-base font-semibold leading-none tracking-tight text-foreground';
const rowButton = 'h-11 sm:h-9';

function Kbd({ children }: { children: string }) {
  return <kbd className="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">{children}</kbd>;
}

/** Per-row action state: one request at a time per row, its error kept on the row. */
function useRowActions(onDone: (id: string) => void) {
  const [busy, setBusy] = useState<Record<string, true>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const inFlight = useRef(new Set<string>());
  const run = useCallback(
    async (id: string, action: () => Promise<unknown>) => {
      if (inFlight.current.has(id)) return;
      inFlight.current.add(id);
      setBusy((b) => ({ ...b, [id]: true }));
      setErrors(({ [id]: _, ...rest }) => rest);
      try {
        await action();
        onDone(id);
      } catch (e) {
        setErrors((x) => ({ ...x, [id]: errorMessage(e) }));
      } finally {
        inFlight.current.delete(id);
        setBusy(({ [id]: _, ...rest }) => rest);
      }
    },
    [onDone],
  );
  return { busy, errors, run };
}

/** Keyset pages of a queue, plus `remove(id)` that drops a reviewed row from the cached pages. */
function useQueue<T extends { id: string }>(queryKey: unknown[], fetchPage: (cursor?: string) => Promise<Page<T>>) {
  const qc = useQueryClient();
  const q = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  // Every loaded row reviewed but more pages exist: fetch the next one instead of looking empty
  // (stops on an error: the queue state then offers "Réessayer").
  const drained = q.data !== undefined && items.length === 0 && q.hasNextPage && !q.isFetchingNextPage && !q.isError;
  const { fetchNextPage } = q;
  useEffect(() => {
    if (drained) void fetchNextPage();
  }, [drained, fetchNextPage]);
  const keyRef = useRef(queryKey);
  keyRef.current = queryKey;
  const remove = useCallback(
    (id: string) => {
      qc.setQueryData<InfiniteData<Page<T>, string | undefined>>(keyRef.current, (old) =>
        old && { ...old, pages: old.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== id) })) },
      );
      // The report counts change with every decision.
      void qc.invalidateQueries({ queryKey: ['report'] });
    },
    [qc],
  );
  return { q, items, remove };
}

/**
 * Focusable rows (one tab stop, roving tabindex) with J/K (or arrows), Home/End and the list's own
 * single-key shortcuts. When the focused row leaves the list, focus moves to the row now in its place.
 */
function ReviewList<T extends { id: string }>({
  label,
  hintId,
  items,
  shortcuts,
  onShortcut,
  renderRow,
}: {
  label: string;
  hintId: string;
  items: T[];
  shortcuts: string;
  onShortcut: (key: string, item: T) => boolean;
  renderRow: (item: T) => ReactNode;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const rowsRef = useRef(new Map<string, HTMLLIElement>());
  const listRef = useRef<HTMLUListElement>(null);
  const focusedInside = useRef(false);
  const prevIds = useRef<string[]>([]);
  const ids = items.map((i) => i.id);
  const current = activeId !== null && ids.includes(activeId) ? activeId : (ids[0] ?? null);

  const focusIndex = (i: number) => {
    const id = ids[Math.max(0, Math.min(i, ids.length - 1))];
    if (id === undefined) return;
    setActiveId(id);
    rowsRef.current.get(id)?.focus();
  };

  const idsKey = ids.join(',');
  useEffect(() => {
    const before = prevIds.current;
    prevIds.current = ids;
    if (activeId === null || ids.includes(activeId) || !focusedInside.current) return;
    const at = before.indexOf(activeId);
    const active = document.activeElement;
    if (at >= 0 && (active === document.body || active === null || !listRef.current?.contains(active) || !active.isConnected)) focusIndex(at);
  }, [idsKey]); // only a change of the rows matters

  function onKeyDown(e: KeyboardEvent<HTMLUListElement>) {
    const target = e.target as HTMLElement;
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const row = target.closest<HTMLElement>('[data-row-id]');
    if (!row) return;
    const i = ids.indexOf(row.dataset.rowId!);
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === 'j' || key === 'ArrowDown') focusIndex(i + 1);
    else if (key === 'k' || key === 'ArrowUp') focusIndex(i - 1);
    else if (key === 'Home') focusIndex(0);
    else if (key === 'End') focusIndex(ids.length - 1);
    // Decisions: one deliberate key press each. A held key (auto-repeat) would otherwise review a
    // chain of rows, focus moving to the next row after each removal; Shift+letter is not a shortcut.
    else if (e.repeat || e.shiftKey) return;
    else if (!(items[i] && onShortcut(key, items[i]))) return;
    e.preventDefault();
  }

  return (
    <ul
      ref={listRef}
      aria-label={label}
      aria-describedby={hintId}
      className="flex flex-col gap-2"
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        focusedInside.current = true;
        const row = (e.target as HTMLElement).closest<HTMLElement>('[data-row-id]');
        if (row) setActiveId(row.dataset.rowId!);
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) focusedInside.current = false;
      }}
    >
      {items.map((item) => (
        <li
          key={item.id}
          data-row-id={item.id}
          ref={(el) => {
            if (el) rowsRef.current.set(item.id, el);
            else rowsRef.current.delete(item.id);
          }}
          tabIndex={item.id === current ? 0 : -1}
          aria-keyshortcuts={shortcuts}
          className={cn(
            'flex flex-col gap-4 rounded-lg border border-border bg-card p-4 outline-none lg:flex-row lg:items-center',
            'focus-visible:border-ring focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30',
            item.id === current && 'border-ring/50',
          )}
        >
          {renderRow(item)}
        </li>
      ))}
    </ul>
  );
}

interface QueueQuery {
  isPending: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  refetch: () => unknown;
  fetchNextPage: () => unknown;
}

/** Under a non-empty list: "Afficher plus", or the failure of the last "load more" with its retry. */
function QueueFooter({ q, noun }: { q: QueueQuery; noun: string }) {
  if (!q.hasNextPage) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      {q.isFetchNextPageError && (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(q.error)}
        </p>
      )}
      <Button variant="secondary" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
        {q.isFetchingNextPage ? 'Chargement…' : q.isFetchNextPageError ? 'Réessayer' : `Afficher plus ${noun}`}
      </Button>
    </div>
  );
}

/** What a queue with no row to show says: loading (also while the next page of a drained queue loads), error, or empty. */
function QueueState({ q, emptyTitle, emptyText, icon }: { q: QueueQuery; emptyTitle: string; emptyText: string; icon: ReactNode }) {
  if (q.isError) {
    return (
      <EmptyState
        role="alert"
        title="Impossible de charger la file"
        description={errorMessage(q.error)}
        action={
          <Button variant="secondary" onClick={() => (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())}>
            Réessayer
          </Button>
        }
      />
    );
  }
  if (q.isPending || q.hasNextPage) return <p className="py-6 text-sm text-muted-foreground">Chargement…</p>;
  return <EmptyState icon={icon} title={emptyTitle} description={emptyText} />;
}

function MatchSide({ title, items }: { title: string; items: MatchItem[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      {items.map((it) => (
        <div key={it.transactionId} className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="font-medium tabular-nums text-foreground">{formatAmount(it.amountMinor, it.currency)}</span>
          <span className="text-sm tabular-nums text-muted-foreground">{formatDay(it.bookedOn)}</span>
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{it.externalId ?? `n° ${it.transactionId}`}</span>
        </div>
      ))}
    </div>
  );
}

/** bank total - ledger total, when every item has the same currency (else null). */
function amountGap(m: Match): string | null {
  const cur = m.items[0]?.currency;
  if (!cur || m.items.some((i) => i.currency !== cur)) return null;
  const sum = (side: string) => m.items.filter((i) => i.side === side).reduce((a, i) => a + BigInt(i.amountMinor), 0n);
  const d = sum('bank') - sum('ledger');
  return d === 0n ? null : formatAmount(d.toString(), cur);
}

const scoreFmt = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function MatchesCard({ campaignId }: { campaignId: string }) {
  const hintId = useId();
  const { q, items, remove } = useQueue<Match>(['review-matches', campaignId], (cursor) => api.listMatches(campaignId, { status: 'proposed', cursor, limit: PAGE_SIZE }));
  const { busy, errors, run } = useRowActions(remove);
  const validate = (m: Match) => void run(m.id, () => api.validateMatch(m.id));
  const reject = (m: Match) => void run(m.id, () => api.rejectMatch(m.id));

  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 p-4 pb-0 sm:p-5 sm:pb-0">
        <div className="flex items-center gap-2">
          <h2 className={h2}>Rapprochements à valider</h2>
          {q.data && <Badge variant="outline">{`${intFmt.format(items.length)}${q.hasNextPage ? '+' : ''}`}</Badge>}
        </div>
        <p id={hintId} className="text-sm text-muted-foreground">
          Dans la liste : <Kbd>J</Kbd> et <Kbd>K</Kbd> pour changer de ligne, <Kbd>V</Kbd> pour valider, <Kbd>R</Kbd> pour rejeter.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 p-4 sm:p-5">
        {items.length === 0 ? (
          <QueueState q={q} icon={<FolderIcon className="h-5 w-5" />} emptyTitle="Aucun rapprochement à valider" emptyText="Les rapprochements incertains du dernier passage apparaîtront ici." />
        ) : (
          <ReviewList
            label="Rapprochements à valider"
            hintId={hintId}
            items={items}
            shortcuts="V R J K"
            onShortcut={(key, m) => {
              if (key === 'v') validate(m);
              else if (key === 'r') reject(m);
              else return false;
              return true;
            }}
            renderRow={(m) => {
              const gap = amountGap(m);
              return (
                <>
                  <div className="flex min-w-0 flex-1 flex-col gap-3">
                    <p className="text-sm text-muted-foreground">
                      <span className="font-medium text-foreground">{MATCH_KIND_LABEL[m.kind] ?? m.kind}</span>, score {scoreFmt.format(m.score)}
                      {gap && <span className="text-foreground">, écart de {gap}</span>}
                    </p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <MatchSide title={SIDE_LABEL.ledger} items={m.items.filter((i) => i.side === 'ledger')} />
                      <MatchSide title={SIDE_LABEL.bank} items={m.items.filter((i) => i.side === 'bank')} />
                    </div>
                    {errors[m.id] && (
                      <p role="alert" className="text-sm text-destructive">
                        {errors[m.id]}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button variant="secondary" className={rowButton} disabled={!!busy[m.id]} onClick={() => validate(m)}>
                      Valider
                    </Button>
                    <Button variant="ghost" className={rowButton} disabled={!!busy[m.id]} onClick={() => reject(m)}>
                      Rejeter
                    </Button>
                  </div>
                </>
              );
            }}
          />
        )}
        {items.length > 0 && <QueueFooter q={q} noun="de rapprochements" />}
      </CardContent>
    </Card>
  );
}

function anomalyDetail(a: Anomaly): string {
  const ids = a.transactionIds;
  const shown = ids.slice(0, 3).map((id) => `n° ${id}`).join(', ');
  const tx = ids.length === 0 ? '' : `${ids.length > 1 ? 'Transactions' : 'Transaction'} ${shown}${ids.length > 3 ? ` et ${ids.length - 3} autres` : ''}`;
  const days = (a.details as { date_gap_days?: unknown } | null)?.date_gap_days;
  const gap = typeof days === 'number' && days !== 0 ? `, écart de ${Math.abs(days)} jour${Math.abs(days) > 1 ? 's' : ''}` : '';
  return `${tx || `Détectée le ${dateFmt.format(new Date(a.createdAt))}`}${gap}`;
}

function AnomaliesCard({ campaignId }: { campaignId: string }) {
  const hintId = useId();
  const { q, items, remove } = useQueue<Anomaly>(['review-anomalies', campaignId], (cursor) => api.listAnomalies(campaignId, { status: 'open', cursor, limit: PAGE_SIZE }));
  const { busy, errors, run } = useRowActions(remove);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const resolve = (a: Anomaly, resolution: 'accepted' | 'dismissed') => {
    const note = notes[a.id]?.trim();
    void run(a.id, () => api.resolveAnomaly(a.id, note ? { resolution, note } : { resolution }));
  };
  const openNote = (a: Anomaly) => setNotes((n) => (a.id in n ? n : { ...n, [a.id]: '' }));

  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 p-4 pb-0 sm:p-5 sm:pb-0">
        <div className="flex items-center gap-2">
          <h2 className={h2}>Anomalies ouvertes</h2>
          {q.data && <Badge variant="outline">{`${intFmt.format(items.length)}${q.hasNextPage ? '+' : ''}`}</Badge>}
        </div>
        <p id={hintId} className="text-sm text-muted-foreground">
          Accepter confirme l’anomalie, Écarter la classe sans suite. Dans la liste : <Kbd>A</Kbd> accepter, <Kbd>E</Kbd> écarter, <Kbd>N</Kbd> ajouter une note.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 p-4 sm:p-5">
        {items.length === 0 ? (
          <QueueState q={q} icon={<WarningIcon className="h-5 w-5" />} emptyTitle="Aucune anomalie ouverte" emptyText="Orphelins, doublons et écarts apparaîtront ici après un rapprochement." />
        ) : (
          <ReviewList
            label="Anomalies ouvertes"
            hintId={hintId}
            items={items}
            shortcuts="A E N J K"
            onShortcut={(key, a) => {
              if (key === 'a') resolve(a, 'accepted');
              else if (key === 'e') resolve(a, 'dismissed');
              else if (key === 'n') openNote(a);
              else return false;
              return true;
            }}
            renderRow={(a) => {
              const t = ANOMALY_LABEL[a.type] ?? { label: a.type, hint: '' };
              const noteId = `note-${a.id}`;
              return (
                <>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <p className="font-medium text-foreground">{t.label}</p>
                    <p className="text-sm text-muted-foreground">{t.hint}</p>
                    <p className="text-sm tabular-nums text-muted-foreground">{anomalyDetail(a)}</p>
                    {a.id in notes && (
                      <div className="mt-2 flex max-w-xl flex-col gap-1.5">
                        <Label htmlFor={noteId}>Note</Label>
                        <Textarea
                          id={noteId}
                          autoFocus
                          rows={2}
                          maxLength={2000}
                          value={notes[a.id]}
                          onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))}
                          className="text-base sm:text-sm"
                        />
                      </div>
                    )}
                    {errors[a.id] && (
                      <p role="alert" className="text-sm text-destructive">
                        {errors[a.id]}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Button variant="secondary" className={rowButton} disabled={!!busy[a.id]} onClick={() => resolve(a, 'accepted')}>
                      Accepter
                    </Button>
                    <Button variant="secondary" className={rowButton} disabled={!!busy[a.id]} onClick={() => resolve(a, 'dismissed')}>
                      Écarter
                    </Button>
                    {!(a.id in notes) && (
                      <Button variant="ghost" className={rowButton} onClick={() => openNote(a)}>
                        Ajouter une note
                      </Button>
                    )}
                  </div>
                </>
              );
            }}
          />
        )}
        {items.length > 0 && <QueueFooter q={q} noun="d’anomalies" />}
      </CardContent>
    </Card>
  );
}

export function AnomaliesPage() {
  const search = useSearch({ from: '/anomalies' });
  const navigate = useNavigate({ from: '/anomalies' });
  const { campaigns, items, campaign } = useSelectedCampaign(search.campagne);

  return (
    <>
      <PageHeader title="Anomalies" description="Validez les rapprochements proposés, puis traitez les anomalies de la campagne." />
      <div className="flex flex-col gap-6">
        {campaigns.isPending && <p className="text-sm text-muted-foreground">Chargement des campagnes…</p>}
        {campaigns.isError && <EmptyState role="alert" title="Impossible de charger les campagnes" description={errorMessage(campaigns.error)} />}
        {campaigns.data && items.length === 0 && (
          <EmptyState className="min-h-96" icon={<WarningIcon className="h-5 w-5" />} title="Aucune campagne" description="Les anomalies apparaissent après le rapprochement d’une campagne." />
        )}
        {campaign && (
          <>
            <CampaignSelect campaigns={items} value={campaign.id} onChange={(id) => void navigate({ search: { campagne: id } })} />
            <MatchesCard key={`m-${campaign.id}`} campaignId={campaign.id} />
            <AnomaliesCard key={`a-${campaign.id}`} campaignId={campaign.id} />
          </>
        )}
      </div>
    </>
  );
}
