import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { api, type RunProgress } from '@/api/client';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Progress } from '@/components/ui/progress';
import { PageHeader } from '@/shell/AppShell';
import { FileUploadIcon, FolderIcon } from '@/shell/icons';
import { STATUS_LABEL } from './CampaignList';
import { PHASE_COUNT, PHASE_LABEL, RUN_STATUS, dateFmt, errorMessage, formatRate, intFmt } from './labels';

const TERMINAL = new Set(['completed', 'partial', 'failed']);

/**
 * Live progress of a run over SSE (`api.getProgress`). The stream is closed on unmount and as soon
 * as the run is terminal: the server ends it then, and a browser EventSource would reconnect.
 */
function useRunProgress(runId: string | undefined, onTerminal: () => void): { progress: RunProgress | null; interrupted: boolean } {
  const [progress, setProgress] = useState<RunProgress | null>(null);
  // The browser retries a dropped stream by itself; say so until the next event arrives.
  const [interrupted, setInterrupted] = useState(false);
  useEffect(() => {
    setProgress(null);
    setInterrupted(false);
    if (!runId) return;
    const es = api.getProgress(runId);
    const onError = () => setInterrupted(true);
    const onProgress = (e: MessageEvent) => {
      const p = JSON.parse(e.data) as RunProgress;
      setInterrupted(false);
      setProgress(p);
      if (TERMINAL.has(p.status)) {
        es.close();
        onTerminal();
      }
    };
    es.addEventListener('progress', onProgress);
    es.addEventListener('error', onError);
    return () => {
      es.removeEventListener('progress', onProgress);
      es.removeEventListener('error', onError);
      es.close();
    };
    // onTerminal only invalidates queries: a new identity must not re-subscribe.
  }, [runId]);
  return { progress, interrupted };
}

/** Current phase = the first one with unfinished jobs; the last one when every job is finished. */
function currentPhase(p: RunProgress): number | null {
  if (p.phases.length === 0) return null;
  return (p.phases.find((ph) => ph.done + ph.failed < ph.total) ?? p.phases.at(-1)!).phase;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums tracking-tight text-foreground">{value}</dd>
    </div>
  );
}

function RunTracking({ runId, progress, interrupted }: { runId: string; progress: RunProgress | null; interrupted: boolean }) {
  const failed = progress?.phases.reduce((s, p) => s + p.failed, 0) ?? 0;
  const failedJobs = useQuery({
    queryKey: ['failed-jobs', runId, failed],
    queryFn: () => api.listFailedJobs(runId),
    enabled: failed > 0,
  });

  if (!progress) return <p className="py-6 text-sm text-muted-foreground">{interrupted ? 'Suivi interrompu, nouvelle tentative…' : 'Connexion au suivi en direct…'}</p>;
  const done = progress.phases.reduce((s, p) => s + p.done, 0);
  const total = progress.phases.reduce((s, p) => s + p.total, 0);
  const phase = currentPhase(progress);
  const byPhase = new Map(progress.phases.map((p) => [p.phase, p]));

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="text-base font-semibold text-foreground">
            {phase === null ? 'Préparation des tâches' : `Phase ${phase}/${PHASE_COUNT}`}
            {phase !== null && <span className="font-normal text-muted-foreground"> : {PHASE_LABEL[phase]}</span>}
          </p>
          <p className="text-sm text-muted-foreground">{RUN_STATUS[progress.status] ?? progress.status}</p>
        </div>
        {interrupted && (
          <p role="status" className="text-sm text-destructive">
            Suivi interrompu, nouvelle tentative…
          </p>
        )}
        <Progress value={total > 0 ? (done / total) * 100 : 0} aria-label="Tâches terminées" className="h-2" />
        <p className="text-sm text-muted-foreground tabular-nums">
          {total > 0 ? `${intFmt.format(done)} tâches sur ${intFmt.format(total)} terminées (${formatRate(done, total)})` : 'Aucune tâche planifiée pour le moment'}
        </p>
      </div>

      <ol className="flex flex-col gap-3" aria-label="Avancement par phase">
        {Array.from({ length: PHASE_COUNT }, (_, i) => i + 1).map((n) => {
          const p = byPhase.get(n);
          return (
            <li key={n} className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[19rem_1fr_9rem]">
              <span className="text-sm text-foreground">
                <span className="tabular-nums text-muted-foreground">{n}.</span> {PHASE_LABEL[n]}
              </span>
              <span className="text-right text-sm tabular-nums text-muted-foreground sm:order-last">
                {p ? `${p.done}/${p.total}` : 'Aucune tâche'}
                {p && p.failed > 0 && <span className="text-destructive">, {p.failed} en échec</span>}
              </span>
              <Progress
                value={p && p.total > 0 ? (p.done / p.total) * 100 : 0}
                aria-label={`Phase ${n} : ${PHASE_LABEL[n]}`}
                className="col-span-2 h-1.5 sm:col-span-1"
              />
            </li>
          );
        })}
      </ol>

      {failed > 0 && (
        <section aria-labelledby="failed-title" className="flex flex-col gap-3 rounded-lg border border-destructive/40 p-4">
          <h3 id="failed-title" className="text-sm font-semibold text-destructive">
            {failed} {failed > 1 ? 'tâches en échec' : 'tâche en échec'}
          </h3>
          {failedJobs.isPending && <p className="text-sm text-muted-foreground">Chargement des erreurs…</p>}
          {failedJobs.isError && <p className="text-sm text-muted-foreground">{errorMessage(failedJobs.error)}</p>}
          {failedJobs.data && (
            <ul className="flex flex-col gap-3">
              {failedJobs.data.items.map((j) => (
                <li key={j.id} className="flex flex-col gap-1">
                  <span className="text-sm font-medium text-foreground">
                    {PHASE_LABEL[j.phase] ?? j.kind} (phase {j.phase})
                  </span>
                  <code className="break-words rounded-md bg-secondary px-2 py-1 font-mono text-xs text-foreground">{j.error ?? 'Erreur non renseignée'}</code>
                  <span className="text-xs text-muted-foreground">
                    Échec après {j.attempts} {j.attempts > 1 ? 'tentatives' : 'tentative'}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-muted-foreground">Une fois le rapprochement terminé, relancez-le pour rejouer ces tâches.</p>
        </section>
      )}
    </div>
  );
}

export function CampaignDetailPage() {
  const { campaignId } = useParams({ from: '/campagnes/$campaignId' });
  const qc = useQueryClient();
  const campaign = useQuery({ queryKey: ['campaign', campaignId], queryFn: () => api.getCampaign(campaignId) });
  const report = useQuery({ queryKey: ['report', campaignId], queryFn: () => api.getReport(campaignId) });
  // Resolves once the refetches settle: returned from the run mutation's onSuccess, it keeps the
  // action pending (button disabled) until the new campaign state is on screen.
  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['campaign', campaignId] }),
      qc.invalidateQueries({ queryKey: ['report', campaignId] }),
      qc.invalidateQueries({ queryKey: ['campaigns'] }),
    ]);
  const runId = campaign.data?.latestRun?.id;
  const { progress, interrupted } = useRunProgress(runId, () => void refresh());
  const run = useMutation({
    mutationFn: (kind: 'start' | 'relaunch') => (kind === 'start' ? api.startRun(campaignId) : api.relaunch(campaignId)),
    onSuccess: refresh,
  });

  if (campaign.isPending) return <p className="py-10 text-center text-sm text-muted-foreground">Chargement de la campagne…</p>;
  if (campaign.isError) {
    return (
      <EmptyState
        role="alert"
        className="min-h-96"
        title="Impossible de charger la campagne"
        description={errorMessage(campaign.error)}
        action={
          <Button variant="secondary" onClick={() => campaign.refetch()}>
            Réessayer
          </Button>
        }
      />
    );
  }

  const c = campaign.data;
  // The run status from the stream is fresher than the campaign row.
  const running = c.status === 'running' || (progress !== null && !TERMINAL.has(progress.status));
  const r = report.data;
  // Starting needs transactions on both sides: with none imported, the primary action is the import link below.
  const canStart = !running && (c.status === 'draft' || c.status === 'ready') && (r?.imported ?? 0) > 0;
  const canRelaunch = !running && TERMINAL.has(c.status);
  const rate = r ? formatRate(r.matched, r.imported) : null;

  return (
    <>
      <PageHeader
        title={c.name}
        description={`Statut : ${(STATUS_LABEL[c.status]?.label ?? c.status).toLowerCase()}, créée le ${dateFmt.format(new Date(c.createdAt))}`}
        actions={
          (canStart || canRelaunch) && (
            <Button onClick={() => run.mutate(canStart ? 'start' : 'relaunch')} disabled={run.isPending}>
              {canStart ? 'Lancer le rapprochement' : 'Relancer le rapprochement'}
            </Button>
          )
        }
      />
      {run.isError && (
        <div role="alert" className="mb-6 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {errorMessage(run.error)}
        </div>
      )}
      <div className="flex flex-col gap-6">
        <Card>
          <CardHeader className="p-4 pb-0 sm:p-6 sm:pb-0">
            <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">Suivi du rapprochement</h2>
          </CardHeader>
          <CardContent className="p-4 sm:p-6">
            {runId ? (
              <RunTracking runId={runId} progress={progress} interrupted={interrupted} />
            ) : (
              <EmptyState
                icon={<FolderIcon className="h-5 w-5" />}
                title="Aucun rapprochement lancé"
                description="Lancez le rapprochement une fois le grand livre et le relevé bancaire importés."
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-4 pb-0 sm:p-6 sm:pb-0">
            <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">Résultat</h2>
          </CardHeader>
          <CardContent className="p-4 sm:p-6">
            {report.isPending && <p className="text-sm text-muted-foreground">Chargement du résultat…</p>}
            {report.isError && <p className="text-sm text-muted-foreground">{errorMessage(report.error)}</p>}
            {r && r.imported === 0 && (
              <EmptyState
                icon={<FileUploadIcon className="h-5 w-5" />}
                title="Aucune transaction importée"
                description="Importez le grand livre et le relevé bancaire de la période."
                action={
                  <Link to="/sources" search={{ campagne: c.id }} className={buttonVariants({ variant: 'secondary' })}>
                    Importer des fichiers
                  </Link>
                }
              />
            )}
            {r && r.imported > 0 && (
              <div className="flex flex-col gap-6">
                <dl className="grid grid-cols-2 gap-6 lg:grid-cols-4">
                  <Stat label="Taux de rapprochement" value={rate ?? '—'} />
                  <Stat label="Transactions importées" value={intFmt.format(r.imported)} />
                  <Stat label="Rapprochées" value={intFmt.format(r.matched)} />
                  <Stat label="Proposées à valider" value={intFmt.format(r.proposed)} />
                </dl>
                <div className="flex flex-wrap gap-2">
                  <Link to="/campagnes/$campaignId/transactions" params={{ campaignId: c.id }} className={buttonVariants({ variant: 'secondary' })}>
                    Explorer les transactions
                  </Link>
                  <Link to="/anomalies" search={{ campagne: c.id }} className={buttonVariants({ variant: 'ghost' })}>
                    Traiter les anomalies
                  </Link>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
