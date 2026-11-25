import { defaultRuleSet, ruleSetSchema } from '@reconcile/core/rules';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, useRef, useState } from 'react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { PageHeader } from '@/shell/AppShell';
import { errorMessage } from './labels';

/**
 * Campaign creation with its rule set. Validation IS `ruleSetSchema` (@reconcile/core/rules, the
 * schema the API applies); its issues are only translated to French here.
 */

interface NumField {
  path: string;
  label: string;
  hint?: string;
  days?: boolean;
}

const SECTIONS: { title: string; description: string; fields: NumField[]; group?: { path: string; legend: string } }[] = [
  {
    title: 'Écarts tolérés',
    description: 'Même référence des deux côtés, montant et date légèrement différents.',
    fields: [
      { path: 'passes.tolerance.amountAbsMinor', label: 'Écart de montant toléré (centimes)', hint: '100 = 1,00 €.' },
      { path: 'passes.tolerance.amountPct', label: 'Écart relatif toléré', hint: 'Part du montant : 0,01 = 1 %.' },
      { path: 'passes.tolerance.dateWindowDays', label: 'Fenêtre de dates, écarts tolérés (jours)', hint: 'De 0 à 14 jours.', days: true },
    ],
  },
  {
    title: 'Rapprochement approché',
    description: 'Sans référence commune : chaque paire candidate reçoit un score de 0 à 1.',
    fields: [
      { path: 'passes.fuzzy.dateWindowDays', label: 'Fenêtre de dates, passe approchée (jours)', hint: 'De 0 à 14 jours.', days: true },
      { path: 'passes.fuzzy.amountScaleMinor', label: 'Écart de montant éliminatoire (centimes)', hint: 'Au-delà, le montant ne compte plus.' },
      { path: 'passes.fuzzy.autoAcceptScore', label: 'Score de validation automatique', hint: 'Entre 0 et 1.' },
      { path: 'passes.fuzzy.proposeScore', label: 'Score minimum pour proposer une paire', hint: 'Entre 0 et 1, au plus le score de validation automatique.' },
      { path: 'passes.fuzzy.ambiguityDelta', label: 'Écart minimum entre deux candidats', hint: 'En dessous, la paire est signalée comme ambiguë.' },
      { path: 'passes.fuzzy.maxBlockSize', label: 'Candidats maximum par écriture', hint: 'Au-delà, l’écriture est signalée comme ambiguë.' },
      { path: 'passes.fuzzy.maxGroupSize', label: 'Écritures maximum dans un groupe', hint: 'Pour un virement qui en couvre plusieurs.' },
    ],
  },
  {
    title: 'Poids du score',
    description: 'Importance de chaque critère dans le score du rapprochement approché.',
    group: { path: 'passes.fuzzy.weights', legend: 'La somme des cinq poids doit valoir 1.' },
    fields: [
      { path: 'passes.fuzzy.weights.amount', label: 'Poids du montant' },
      { path: 'passes.fuzzy.weights.date', label: 'Poids de la date' },
      { path: 'passes.fuzzy.weights.reference', label: 'Poids de la référence' },
      { path: 'passes.fuzzy.weights.counterparty', label: 'Poids du tiers' },
      { path: 'passes.fuzzy.weights.label', label: 'Poids du libellé' },
    ],
  },
  {
    title: 'Calcul',
    description: 'Découpage du travail en tâches parallèles.',
    fields: [{ path: 'buckets', label: 'Nombre de partitions', hint: 'Entier positif, 64 par défaut.' }],
  },
];
const FIELDS = SECTIONS.flatMap((s) => s.fields);

const getAt = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v as Record<string, unknown>)[k], o);
function setAt(o: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let cur = o;
  for (const k of keys.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
  cur[keys.at(-1)!] = value;
}
const display = (n: number) => String(n).replace('.', ',');
/** "0,35" or "0.35" -> 0.35; empty or not a number -> NaN (the schema reports it). */
const parseNum = (s: string) => (s.trim() === '' ? Number.NaN : Number(s.trim().replace(',', '.')));

type Issue = { code: string; path: PropertyKey[]; message: string; minimum?: unknown; maximum?: unknown; inclusive?: boolean; expected?: string };

/** One French message per field path; refinements of the fuzzy pass go to the field they concern. */
function toErrors(issues: Issue[], weightsSum: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of issues) {
    let path = i.path.join('.');
    let msg: string;
    if (i.code === 'custom' && /weights/.test(i.message)) {
      path = 'passes.fuzzy.weights';
      msg = `La somme des poids doit valoir 1 (actuellement ${weightsSum}).`;
    } else if (i.code === 'custom' && /proposeScore/.test(i.message)) {
      path = 'passes.fuzzy.proposeScore';
      msg = 'Doit être inférieur ou égal au score de validation automatique.';
    } else if (i.code === 'invalid_type') {
      msg = i.expected === 'int' ? 'Saisissez un nombre entier.' : 'Saisissez un nombre.';
    } else if (i.code === 'too_big') {
      const days = FIELDS.find((f) => f.path === path)?.days;
      msg = days ? `${i.maximum} jours au maximum.` : `${display(Number(i.maximum))} au maximum.`;
    } else if (i.code === 'too_small') {
      msg = i.inclusive ? `${display(Number(i.minimum))} au minimum.` : `Doit être supérieur à ${display(Number(i.minimum))}.`;
    } else {
      msg = 'Valeur refusée.';
    }
    out[path] ??= msg;
  }
  return out;
}

export function CampaignNewPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState('');
  const [exact, setExact] = useState(defaultRuleSet.passes.exact.enabled);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(FIELDS.map((f) => [f.path, display(getAt(defaultRuleSet, f.path) as number)])),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Rule parameters are progressive disclosure: closed by default, opened on a rule error.
  const [rulesOpen, setRulesOpen] = useState(false);

  const create = useMutation({
    mutationFn: api.createCampaign,
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ['campaigns'] });
      void navigate({ to: '/campagnes/$campaignId', params: { campaignId: c.id } });
    },
  });

  function buildRuleSet(): unknown {
    const rs = structuredClone(defaultRuleSet) as unknown as Record<string, unknown>;
    for (const f of FIELDS) setAt(rs, f.path, parseNum(values[f.path] ?? ''));
    setAt(rs, 'passes.exact.enabled', exact);
    return rs;
  }

  function weightsSum(): string {
    const sum = ['amount', 'date', 'reference', 'counterparty', 'label'].reduce((s, k) => s + parseNum(values[`passes.fuzzy.weights.${k}`] ?? ''), 0);
    return Number.isFinite(sum) ? display(Math.round(sum * 1000) / 1000) : '?';
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = 'Donnez un nom à la campagne.';
    else if (name.trim().length > 200) next.name = '200 caractères au maximum.';
    const parsed = ruleSetSchema.safeParse(buildRuleSet());
    if (!parsed.success) Object.assign(next, toErrors(parsed.error.issues as Issue[], weightsSum()));
    setErrors(next);
    if (Object.keys(next).some((k) => k !== 'name')) setRulesOpen(true);
    if (Object.keys(next).length > 0) {
      // Focus the first invalid field (DOM order).
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    create.mutate({ name: name.trim(), ruleSet: parsed.data });
  }

  const errorCount = Object.keys(errors).length;
  const field = (f: NumField) => {
    const id = `f-${f.path.replaceAll('.', '-')}`;
    const err = errors[f.path];
    // A weights-sum error marks the five weight inputs invalid; the message sits under the group.
    const invalid = err !== undefined || (f.path.startsWith('passes.fuzzy.weights.') && errors['passes.fuzzy.weights'] !== undefined);
    return (
      <div key={f.path} className="flex flex-col gap-1.5">
        <Label htmlFor={id} className={err ? 'text-destructive' : 'text-foreground'}>
          {f.label}
        </Label>
        <Input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={values[f.path]}
          onChange={(e) => setValues((v) => ({ ...v, [f.path]: e.target.value }))}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={err ?? f.hint ? `${id}-desc` : f.path.startsWith('passes.fuzzy.weights.') ? 'weights-desc' : undefined}
          className={invalid ? 'border-destructive text-base sm:text-sm' : 'text-base sm:text-sm'}
        />
        {(err ?? f.hint) && (
          <p id={`${id}-desc`} className={err ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
            {err ?? f.hint}
          </p>
        )}
      </div>
    );
  };

  return (
    <>
      <PageHeader title="Nouvelle campagne" description="Les règles par défaut conviennent à la plupart des comptes." />
      <form ref={formRef} noValidate onSubmit={onSubmit} aria-label="Nouvelle campagne" className="flex flex-col gap-6">
        {errorCount > 0 && (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            Corrigez {errorCount} {errorCount > 1 ? 'champs' : 'champ'} avant de créer la campagne.
          </div>
        )}
        {create.isError && (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            {errorMessage(create.error)}
          </div>
        )}
        <Card>
          <CardContent className="flex flex-col gap-6 p-4 sm:p-6">
            <div className="flex max-w-2xl flex-col gap-1.5">
              <Label htmlFor="f-name" className={errors.name ? 'text-destructive' : 'text-foreground'}>
                Nom de la campagne
              </Label>
              {/* One field and the primary action on one row: the rules below are optional. */}
              <div className="flex gap-2">
                <Input
                  id="f-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Compte courant — novembre 2026"
                  autoComplete="off"
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby="f-name-desc"
                  className={errors.name ? 'h-11 min-w-0 flex-1 border-destructive text-base sm:text-sm' : 'h-11 min-w-0 flex-1 text-base sm:text-sm'}
                />
                {/* Short label on phones so the name stays readable in the field. */}
                <Button type="submit" className="h-11" disabled={create.isPending} aria-label="Créer la campagne">
                  <span className="sm:hidden">Créer</span>
                  <span className="hidden sm:inline">Créer la campagne</span>
                </Button>
              </div>
              <p id="f-name-desc" className={errors.name ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
                {errors.name ?? 'Par exemple le compte et la période rapprochés.'}
              </p>
            </div>
            <div className="flex max-w-xl flex-col gap-1.5">
              <Label htmlFor="f-exact">Correspondances exactes</Label>
              <NativeSelect id="f-exact" value={exact ? 'on' : 'off'} onChange={(e) => setExact(e.target.value === 'on')} className="text-base sm:text-sm">
                <option value="on">Rechercher d’abord (même montant, même date, même référence)</option>
                <option value="off">Ne pas rechercher</option>
              </NativeSelect>
            </div>
          </CardContent>
        </Card>
        <details open={rulesOpen} onToggle={(e) => setRulesOpen(e.currentTarget.open)} className="group flex flex-col gap-6">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-base font-semibold text-foreground focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30 [&::-webkit-details-marker]:hidden">
            <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90">
              <path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Règles de rapprochement
          </summary>
          <div className="mt-4 flex flex-col gap-6">
            {SECTIONS.map((s) => (
              <Card key={s.title}>
                <CardContent className="p-4 sm:p-6">
                  <fieldset className="flex flex-col gap-5" aria-describedby={s.group ? 'weights-desc' : undefined}>
                    <legend className="mb-5">
                      <span className="block text-base font-semibold tracking-tight text-foreground">{s.title}</span>
                      <span className="mt-1 block text-sm text-muted-foreground">{s.description}</span>
                    </legend>
                    <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">{s.fields.map(field)}</div>
                    {s.group && (
                      <p
                        id="weights-desc"
                        data-invalid={errors[s.group.path] ? true : undefined}
                        className={errors[s.group.path] ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
                      >
                        {errors[s.group.path] ?? s.group.legend}
                      </p>
                    )}
                  </fieldset>
                </CardContent>
              </Card>
            ))}
          </div>
        </details>
      </form>
    </>
  );
}
