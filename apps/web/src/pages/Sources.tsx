import { presets } from '@reconcile/ingest/presets';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { type FormEvent, Fragment, useState } from 'react';
import { ApiError, type ImportRow, type Profile, type Side, api } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { PageHeader } from '@/shell/AppShell';
import { FileUploadIcon } from '@/shell/icons';
import { IMPORT_STATUS, SIDE_LABEL, dateFmt, dateTimeFmt, errorMessage, intFmt } from './labels';

const PRESETS = [
  { key: 'csvFr', label: 'CSV français, dates 14.11.2026' },
  { key: 'csvUs', label: 'CSV américain, dates 11/14/2026' },
  { key: 'ndjson', label: 'NDJSON, dates 2026-11-14' },
] as const;

const h2 = 'text-base font-semibold leading-none tracking-tight text-foreground';
const fieldText = 'text-base sm:text-sm';

// The Cornflower registry has no base-ui alert item (alert-base returns 404), so this one block is hand-built.
function Alert({ children }: { children: string }) {
  return <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">{children}</div>;
}

function FieldError({ id, children }: { id: string; children?: string }) {
  return children ? <p id={id} className="text-xs text-destructive">{children}</p> : null;
}

const profileFormat = (p: Profile) => {
  const v = (p.profile ?? {}) as { format?: string; dateFormat?: string };
  // The date pattern shown as an example date (14 Nov 2026), not as format codes.
  const example = v.dateFormat?.replace('DD', '14').replace('MM', '11').replace('YYYY', '2026');
  return { format: v.format?.toUpperCase() ?? '—', dateFormat: example ?? '—' };
};

function NewProfileForm({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [config, setConfig] = useState(() => JSON.stringify(presets.csvFr, null, 2));
  const [errors, setErrors] = useState<{ name?: string; config?: string }>({});
  const create = useMutation({
    mutationFn: api.createProfile,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['profiles'] });
      onDone();
    },
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next: typeof errors = {};
    if (!name.trim()) next.name = 'Donnez un nom au profil.';
    let profile: unknown;
    try {
      profile = JSON.parse(config);
    } catch {
      next.config = 'Configuration illisible : vérifiez le JSON (guillemets, virgules, accolades).';
    }
    setErrors(next);
    if (next.name || next.config) return;
    create.mutate({ name: name.trim(), profile });
  }

  const createError =
    create.error instanceof ApiError && create.error.status === 409
      ? 'Un profil porte déjà ce nom.'
      : create.error instanceof ApiError && create.error.status === 400
        ? 'Configuration refusée : colonnes montant et date, format de date et séparateur décimal sont obligatoires.'
        : create.error && errorMessage(create.error);

  return (
    <form noValidate onSubmit={onSubmit} aria-label="Nouveau profil" className="flex flex-col gap-4 rounded-lg border border-border p-4">
      {createError && <Alert>{createError}</Alert>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-name">Nom du profil</Label>
          <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Relevé Crédit Agricole (CSV)" autoComplete="off" aria-invalid={errors.name ? true : undefined} aria-describedby="p-name-err" className={fieldText} />
          <FieldError id="p-name-err">{errors.name}</FieldError>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-preset">Partir du modèle</Label>
          <NativeSelect id="p-preset" defaultValue="csvFr" onChange={(e) => setConfig(JSON.stringify(presets[e.target.value as keyof typeof presets], null, 2))} className={fieldText}>
            {PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="p-config">Configuration (JSON)</Label>
        <Textarea id="p-config" value={config} onChange={(e) => setConfig(e.target.value)} spellCheck={false} rows={12} aria-invalid={errors.config ? true : undefined} aria-describedby="p-config-desc" className="font-mono text-xs" />
        <p id="p-config-desc" className={errors.config ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
          {errors.config ?? 'Colonnes du montant (amount) et de la date (bookedOn) obligatoires.'}
        </p>
      </div>
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="secondary" onClick={onDone}>
          Annuler
        </Button>
        <Button type="submit" disabled={create.isPending}>
          Enregistrer le profil
        </Button>
      </div>
    </form>
  );
}

function ProfilesCard() {
  const [creating, setCreating] = useState(false);
  const q = useQuery({ queryKey: ['profiles'], queryFn: () => api.listProfiles({ limit: 500 }) });
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 p-4 sm:p-5">
        <h2 className={h2}>Profils de source</h2>
        {!creating && (
          <Button variant="secondary" onClick={() => setCreating(true)}>
            Nouveau profil
          </Button>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4 p-4 pt-0 sm:p-5 sm:pt-0">
        <p className="text-sm text-muted-foreground">Colonnes et formats de chaque type de fichier.</p>
        {creating && <NewProfileForm onDone={() => setCreating(false)} />}
        {q.isPending && <p className="text-sm text-muted-foreground">Chargement des profils…</p>}
        {q.isError && <Alert>{errorMessage(q.error)}</Alert>}
        {q.data && q.data.items.length === 0 && !creating && <p className="text-sm text-muted-foreground">Aucun profil : créez-en un avant d’importer un fichier.</p>}
        {q.data && q.data.items.length > 0 && (
          <Table aria-label="Profils de source">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Nom</TableHead>
                <TableHead scope="col">Format</TableHead>
                <TableHead scope="col" className="hidden sm:table-cell">
                  Dates
                </TableHead>
                <TableHead scope="col" className="hidden text-right sm:table-cell">
                  Créé le
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.items.map((p) => {
                const f = profileFormat(p);
                return (
                  <TableRow key={p.id}>
                    <TableCell className="font-medium text-foreground">{p.name}</TableCell>
                    <TableCell>{f.format}</TableCell>
                    <TableCell className="hidden sm:table-cell">{f.dateFormat}</TableCell>
                    <TableCell className="hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell">{dateFmt.format(new Date(p.createdAt))}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function UploadForm({ campaignId, profiles }: { campaignId: string; profiles: Profile[] }) {
  const qc = useQueryClient();
  const [side, setSide] = useState<Side>('ledger');
  const [profileId, setProfileId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<{ profile?: string; file?: string }>({});
  const upload = useMutation({
    mutationFn: (u: { side: Side; profileId: string; file: File }) => api.uploadImport(campaignId, u),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['imports', campaignId] }),
  });
  const effectiveProfile = profileId || profiles[0]?.id || '';

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next: typeof errors = {};
    if (!effectiveProfile) next.profile = 'Créez d’abord un profil de source.';
    if (!file) next.file = 'Choisissez le fichier à importer.';
    setErrors(next);
    if (next.profile || next.file) return;
    upload.mutate({ side, profileId: effectiveProfile, file: file! });
  }

  return (
    <form noValidate onSubmit={onSubmit} aria-label="Importer un fichier" className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="u-side">Côté</Label>
          <NativeSelect id="u-side" value={side} onChange={(e) => setSide(e.target.value as Side)} className={fieldText}>
            <option value="ledger">{SIDE_LABEL.ledger}</option>
            <option value="bank">{SIDE_LABEL.bank}</option>
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="u-profile">Profil de source</Label>
          <NativeSelect id="u-profile" value={effectiveProfile} onChange={(e) => setProfileId(e.target.value)} error={Boolean(errors.profile)} aria-describedby="u-profile-err" className={fieldText}>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
          <FieldError id="u-profile-err">{errors.profile}</FieldError>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="u-file">Fichier</Label>
          <Input
            id="u-file"
            type="file"
            accept=".csv,.json,.ndjson,.txt"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            aria-invalid={errors.file ? true : undefined}
            aria-describedby="u-file-err"
            className="h-10 py-2 text-sm"
          />
          <FieldError id="u-file-err">{errors.file}</FieldError>
        </div>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          {upload.isError && <Alert>{errorMessage(upload.error)}</Alert>}
          {upload.isSuccess && (
            <p role="status" className="text-sm text-foreground">
              « {upload.data.originalName ?? 'Fichier'} » reçu : lecture en cours, suivez son statut ci-dessous.
            </p>
          )}
        </div>
        <Button type="submit" disabled={upload.isPending}>
          Importer
        </Button>
      </div>
    </form>
  );
}

function ImportErrors({ imp }: { imp: ImportRow }) {
  const name = imp.originalName ?? `import n° ${imp.id}`;
  const q = useQuery({ queryKey: ['import-errors', imp.id], queryFn: () => api.listImportErrors(imp.id, { limit: 100 }) });
  if (q.isPending) return <p className="text-sm text-muted-foreground">Chargement des lignes rejetées…</p>;
  if (q.isError) return <p className="text-sm text-muted-foreground">{errorMessage(q.error)}</p>;
  if (q.data.items.length === 0) return <p className="text-sm text-muted-foreground">Aucune ligne rejetée pour ce fichier.</p>;
  return (
    <div className="flex flex-col gap-2">
      <Table aria-label={`Lignes rejetées de ${name}`}>
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="w-20">
              Ligne
            </TableHead>
            <TableHead scope="col">Motif</TableHead>
            <TableHead scope="col" className="hidden md:table-cell">
              Contenu
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {q.data.items.map((e) => (
            <TableRow key={e.id}>
              <TableCell className="tabular-nums">{e.lineNo ?? '—'}</TableCell>
              <TableCell className="break-words text-foreground">{e.message}</TableCell>
              <TableCell className="hidden max-w-md truncate font-mono text-xs text-muted-foreground md:table-cell">{e.raw ?? '—'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {q.data.nextCursor && <p className="text-xs text-muted-foreground">Seules les 100 premières lignes rejetées sont affichées.</p>}
    </div>
  );
}

function ImportHistory({ campaignId }: { campaignId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['imports', campaignId],
    queryFn: () => api.listImports(campaignId, { limit: 500 }),
    // Poll while a file is still being read.
    refetchInterval: (query) => (query.state.data?.items.some((i) => i.status === 'pending' || i.status === 'running') ? 2000 : false),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['imports', campaignId] });
  const retry = useMutation({ mutationFn: api.retryImport, onSettled: refresh });
  const remove = useMutation({ mutationFn: api.deleteImport, onSettled: refresh });
  const actionError = retry.error ?? remove.error;

  if (q.isPending) return <p className="text-sm text-muted-foreground">Chargement des imports…</p>;
  if (q.isError) return <Alert>{errorMessage(q.error)}</Alert>;
  if (q.data.items.length === 0) {
    return <EmptyState icon={<FileUploadIcon className="h-5 w-5" />} title="Aucun fichier importé dans cette campagne" description="Importez le grand livre et le relevé bancaire de la période." />;
  }
  return (
    <div className="flex flex-col gap-3">
      {actionError && <Alert>{errorMessage(actionError)}</Alert>}
      <Table aria-label="Historique des imports">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Fichier</TableHead>
            <TableHead scope="col">Statut</TableHead>
            <TableHead scope="col" className="hidden whitespace-nowrap text-right sm:table-cell">
              Lignes lues
            </TableHead>
            <TableHead scope="col" className="hidden text-right lg:table-cell">
              Importé le
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {q.data.items.map((i) => {
            const s = IMPORT_STATUS[i.status] ?? { label: i.status, variant: 'outline' as const };
            const name = i.originalName ?? `Import n° ${i.id}`;
            return (
              <Fragment key={i.id}>
                <TableRow>
                  <TableCell className="align-top">
                    <span className="block font-medium text-foreground [overflow-wrap:anywhere]">{name}</span>
                    <span className="block text-xs text-muted-foreground">{SIDE_LABEL[i.side]}</span>
                    <div className="-ml-3 mt-1 flex flex-wrap gap-x-1">
                      <Button variant="ghost" size="sm" className="h-11 sm:h-8" aria-expanded={open === i.id} onClick={() => setOpen(open === i.id ? null : i.id)}>
                        {open === i.id ? 'Masquer les lignes rejetées' : 'Voir les lignes rejetées'}
                      </Button>
                      {i.status === 'failed' && (
                        <>
                          <Button variant="ghost" size="sm" className="h-11 sm:h-8" disabled={retry.isPending} onClick={() => {
                              remove.reset();
                              retry.mutate(i.id);
                            }}>
                            Réessayer
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-11 text-destructive hover:text-destructive sm:h-8"
                            disabled={remove.isPending}
                            onClick={() => {
                              if (!window.confirm(`Supprimer l’import « ${name} » et les transactions déjà lues ? Cette action est définitive.`)) return;
                              retry.reset();
                              remove.mutate(i.id);
                            }}
                          >
                            Supprimer
                          </Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top">
                    <Badge variant={s.variant}>{s.label}</Badge>
                  </TableCell>
                  <TableCell className="hidden text-right align-top tabular-nums sm:table-cell">{intFmt.format(Number(i.rowsCommitted))}</TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right align-top tabular-nums text-muted-foreground lg:table-cell">{dateTimeFmt.format(new Date(i.createdAt))}</TableCell>
                </TableRow>
                {open === i.id && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="bg-secondary/30 p-4">
                      <ImportErrors imp={i} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function ImportsCard() {
  const search = useSearch({ from: '/sources' });
  const navigate = useNavigate({ from: '/sources' });
  const campaigns = useQuery({ queryKey: ['campaigns', { limit: 500 }], queryFn: () => api.listCampaigns({ limit: 500 }) });
  const profiles = useQuery({ queryKey: ['profiles'], queryFn: () => api.listProfiles({ limit: 500 }) });
  const items = campaigns.data?.items ?? [];
  const campaignId = items.some((c) => c.id === search.campagne) ? search.campagne! : items[0]?.id;

  return (
    <Card>
      <CardHeader className="p-4 pb-0 sm:p-5 sm:pb-0">
        <h2 className={h2}>Imports</h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-6 p-4 sm:p-5">
        {campaigns.isPending && <p className="text-sm text-muted-foreground">Chargement des campagnes…</p>}
        {campaigns.isError && <Alert>{errorMessage(campaigns.error)}</Alert>}
        {campaigns.data && items.length === 0 && (
          <EmptyState icon={<FileUploadIcon className="h-5 w-5" />} title="Aucune campagne" description="Créez une campagne pour y importer un grand livre et un relevé bancaire." />
        )}
        {campaignId && (
          <>
            <div className="flex max-w-md flex-col gap-1.5">
              <Label htmlFor="u-campaign">Campagne</Label>
              <NativeSelect id="u-campaign" value={campaignId} onChange={(e) => void navigate({ search: { campagne: e.target.value } })} className={fieldText}>
                {items.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <UploadForm key={campaignId} campaignId={campaignId} profiles={profiles.data?.items ?? []} />
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold text-foreground">Historique</h3>
              <ImportHistory campaignId={campaignId} />
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Sources & imports: upload per campaign and side (main task), import history, source profiles. */
export function SourcesPage() {
  return (
    <>
      <PageHeader title="Sources & imports" description="Importez les fichiers de vos campagnes et suivez leur lecture." />
      <div className="flex flex-col gap-6">
        <ImportsCard />
        <ProfilesCard />
      </div>
    </>
  );
}
