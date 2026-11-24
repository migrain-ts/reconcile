# Reconcile Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Moteur de rapprochement bancaire (import CSV/JSON, matching en 3 passes, anomalies, campagnes reprenables, API + UI) dont le 10M de transactions au total est prouvé par benchmark local reproductible.

**Architecture:** Monorepo pnpm. Postgres sert de stockage ET de file de jobs (`FOR UPDATE SKIP LOCKED`). Des processus workers TS exécutent import et passes ; passes 1-2 en SQL set-based, passe 3 (flou) en TS en streaming sur le résidu. Les phases de jobs sont des barrières (pas d'orchestrateur séparé).

**Tech Stack:** Node LTS, TypeScript strict, pnpm, vitest + fast-check, `pg` + `pg-copy-streams`, `csv-parse`, `stream-json`, Fastify + zod + `@fastify/multipart`, testcontainers (`@testcontainers/postgresql`), pino, prom-client, OpenTelemetry, React + Vite, Docker Compose (Postgres, Prometheus, Grafana).

**Spec:** `docs/superpowers/specs/2026-11-24-reconcile-design.md`

## Global Constraints

- TypeScript `strict: true`; montants en `bigint` (unités mineures) côté TS, `bigint` côté Postgres ; jamais de flottants pour l'argent.
- Mémoire par processus bornée, indépendante de la taille de campagne (aucun `SELECT *` non curseur sur `transactions`).
- Idempotence : un index unique partiel interdit une transaction dans deux matches actifs ; tout job rejoué efface d'abord sa propre sortie (`matches.job_id`).
- Déterminisme : mêmes données + mêmes règles = mêmes résultats ; départages par `id` croissant.
- Objectif requis : 10M transactions au total (≈5M/côté) ; extensible : 10M par côté. Benchmark officiel **local sur le Mac, aucun cloud payant**, matériel et réglages Postgres cités dans chaque rapport.
- Aucune cible de perf chiffrée avant la mesure de base à 1M (Task 19).
- `docs/ARCHITECTURE.md` mis à jour dans le commit de chaque tâche (section de la tâche).
- Commits : pas de co-auteur, jamais de `git push` sans accord explicite de l'utilisateur. Développement dans un worktree (`superpowers:using-git-worktrees`).
- Valeurs par défaut du rule set (choix du plan, modifiables) : passe tolérance `amountAbsMinor 100`, `amountPct 0`, `dateWindowDays 3` ; passe floue `dateWindowDays 7`, `maxBlockSize 2000`, `maxGroupSize 5`, poids `amount .35 / date .15 / reference .20 / counterparty .15 / label .15`, `autoAcceptScore .95`, `proposeScore .70`, `ambiguityDelta .05`, `buckets 64`. `dateWindowDays` ≤ 14 (validé), sinon rejet.

## Review Focus

1. CSV réel : BOM UTF-8, fins de ligne CRLF, retours à la ligne dans champs entre guillemets, délimiteur `;` (Task 7).
2. Devises à exposant ≠ 2 (JPY 0, BHD 3) : « 1 234,56 », négatifs, parenthèses → bon `amountMinor` (Task 2).
3. Références/libellés vides des deux côtés : `""` n'égale jamais `""` ; similarité de deux chaînes vides = 0, pas de faux match (Tasks 3, 11, 12, 13).
4. Même fichier réimporté (ou import relancé après crash) : aucune ligne dupliquée (Task 8).
5. Campagne sans ligne d'un côté, ou 0 transaction : taux de rapprochement défini (0, pas `NaN`), rapport et UI sans division par zéro (Task 14).

---

### Task 1: Scaffold du monorepo

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.workspace.ts`, `.gitignore`, `docker-compose.yml`, `docs/ARCHITECTURE.md`
- Create: `packages/{core,db,ingest,bench}/package.json` + `tsconfig.json`, `apps/{api,worker,web}/package.json` (noms `@reconcile/<dir>`)
- Test: `packages/core/src/smoke.test.ts`

**Interfaces:**
- Produces: scripts racine `pnpm test`, `pnpm typecheck` ; `docker-compose.yml` avec service `postgres` (17), `prometheus`, `grafana` ; `docs/ARCHITECTURE.md` avec sections vides par composant.

- [ ] **Step 1:** `git init`, créer les fichiers ci-dessus. Le test `smoke.test.ts` asserte `1 + 1 === 2`.
- [ ] **Step 2:** Run `pnpm install && pnpm test` — Expected: 1 test PASS ; `pnpm typecheck` sans erreur.
- [ ] **Step 3:** Run `docker compose up -d postgres && docker compose exec postgres pg_isready` — Expected: `accepting connections`.
- [ ] **Step 4:** Commit `chore: scaffold monorepo`.

### Task 2: Normalisation (`packages/core`)

**Files:**
- Create: `packages/core/src/normalize.ts`, `packages/core/src/types.ts`
- Test: `packages/core/src/normalize.test.ts`

**Interfaces:**
- Produces (types.ts): `type Side = 'ledger' | 'bank'` ; `interface NormalizedTx { side: Side; externalId: string | null; amountMinor: bigint; currency: string; bookedOn: string /* YYYY-MM-DD */; referenceNorm: string; counterpartyNorm: string; labelNorm: string; dedupKey: string; bucket: number }`
- Produces (normalize.ts):
  - `currencyExponent(code: string): number` (ISO 4217 ; code inconnu → throw)
  - `parseAmount(input: string, opts: { decimalSeparator: '.' | ','; thousandSeparator?: string; negativeParentheses?: boolean }, currency: string): bigint`
  - `parseDate(input: string, format: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'DD.MM.YYYY'): string` (date inexistante → throw)
  - `normalizeText(s: string): string` (NFD sans accents, minuscules, non-alphanum → espace unique, trim)
  - `normalizeReference(s: string): string` (majuscules, alphanum uniquement)
  - `bucketOf(currency: string, amountMinor: bigint, buckets: number): number` (hash stable, `0 ≤ b < buckets`)
  - `computeDedupKey(t: Omit<NormalizedTx, 'dedupKey' | 'bucket'>): string` (sha1 hex des champs normalisés)

- [ ] **Step 1: Tests**, avec ces assertions : `parseAmount('1 234,56', {decimalSeparator:',', thousandSeparator:' '}, 'EUR') === 123456n` ; `parseAmount('1234', {decimalSeparator:'.'}, 'JPY') === 1234n` ; `parseAmount('1.234', {decimalSeparator:'.'}, 'BHD') === 1234n` ; `parseAmount('(12.50)', {decimalSeparator:'.', negativeParentheses:true}, 'USD') === -1250n` ; `parseAmount('12.505', …, 'EUR')` throw (plus de décimales que l'exposant) ; `parseDate('2025-02-30','YYYY-MM-DD')` throw, `parseDate('29/02/2024','DD/MM/YYYY') === '2024-02-29'` ; `normalizeText('  Café-Du  MARCHÉ ') === 'cafe du marche'` ; `normalizeReference('fr-76/ab 12') === 'FR76AB12'` ; propriété fast-check : `0 ≤ bucketOf(c, a, 64) < 64` et stable.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/core test` — Expected: FAIL (fonctions non définies).
- [ ] **Step 3:** Implémenter. Parsing montant par manipulation de chaîne + `BigInt`, jamais `parseFloat`.
- [ ] **Step 4:** Run le même test — Expected: PASS. Commit `feat(core): normalisation`.

### Task 3: Rule sets et scoring (`packages/core`)

**Files:**
- Create: `packages/core/src/rules.ts`, `packages/core/src/score.ts`
- Test: `packages/core/src/rules.test.ts`, `packages/core/src/score.test.ts`

**Interfaces:**
- Consumes: `NormalizedTx` (Task 2).
- Produces: `RuleSet` (zod schema `ruleSetSchema` + type), `defaultRuleSet: RuleSet` (valeurs des Global Constraints), `parseRuleSet(input: unknown): RuleSet` (rejette `dateWindowDays > 14`, poids ne sommant pas à 1 ± 1e-9).
  `similarity(a: string, b: string): number` (Dice sur trigrammes + ensemble de tokens, ∈ [0,1], **vide → 0**).
  `scoreCandidate(l: NormalizedTx, b: NormalizedTx, cfg: RuleSet['passes']['fuzzy']): { score: number; components: { amount: number; date: number; reference: number; counterparty: number; label: number } }` (monnaies différentes → score 0).

- [ ] **Step 1: Tests** : `similarity('', '') === 0` ; `similarity('abc shop','abc shop') === 1` ; `similarity('abc','xyz') === 0` ; `parseRuleSet({...defaultRuleSet, passes:{...,fuzzy:{...,dateWindowDays:15}}})` throw ; deux tx identiques (champs vides sauf montant/date/devise) → composants reference/counterparty/label = 0 ; tx identiques complètes → `score === 1` ; devises différentes → `0` ; score monotone décroissant avec l'écart de montant (fast-check).
- [ ] **Step 2:** Run `pnpm --filter @reconcile/core test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; composante montant = `max(0, 1 - |Δ| / toleranceMontant)` avec tolérance dérivée du rule set ; composante date = `max(0, 1 - |Δjours| / dateWindowDays)`.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(core): rule sets et scoring`.

### Task 4: Schéma PostgreSQL et harnais de test DB (`packages/db`)

**Files:**
- Create: `packages/db/migrations/001_init.sql`, `packages/db/src/migrate.ts`, `packages/db/src/testing.ts`, `packages/db/src/pool.ts`
- Test: `packages/db/src/schema.test.ts`

**Interfaces:**
- Produces: `createPool(url?: string): Pool` ; `runMigrations(pool: Pool): Promise<void>` (fichiers numérotés, table `schema_migrations`) ; `withTestDb(fn: (pool: Pool) => Promise<void>): Promise<void>` (testcontainers Postgres 17, base fraîche + migrations).
- Tables (spec §5.2) : `source_profiles`, `campaigns(status: draft|ready|running|completed|partial|failed)`, `campaign_runs(status: queued|running|completed|partial|failed, rule_snapshot jsonb)`, `imports(side, sha256, rows_committed, status, source_profile_id)` avec `UNIQUE(campaign_id, side, sha256)`, `import_errors`, `transactions` (colonnes de `NormalizedTx` + `campaign_id`, `import_id`, `raw jsonb`, `id bigserial`), `matches(id, campaign_id, run_id, job_id, pass int, score real, status: auto|proposed|validated|rejected, kind: one_to_one|one_to_many|many_to_one)`, `match_items(match_id, transaction_id, campaign_id, active bool)` avec **index unique partiel** `ON match_items(transaction_id) WHERE active`, `anomalies(type, status, campaign_id, run_id, transaction_ids bigint[], details jsonb)`, `jobs` (voir Task 5), `rule_sets`.

- [ ] **Step 1: Tests** (`withTestDb`) : migrations appliquées deux fois sans erreur ; insérer deux `match_items` actifs pour la même `transaction_id` → erreur `23505` ; deux `imports` avec même `(campaign_id, side, sha256)` → `23505`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/db test` — Expected: FAIL.
- [ ] **Step 3:** Écrire la migration SQL et les helpers. Index de `transactions` limités à la clé primaire et `(campaign_id, side, bucket)` ici ; les index de matching sont décidés sur preuves `EXPLAIN` en Tasks 11-13.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(db): schéma et harnais de test`.

### Task 5: File de jobs (`packages/db`)

**Files:**
- Create: `packages/db/src/jobs.ts`
- Test: `packages/db/src/jobs.test.ts`

**Interfaces:**
- Produces: `type JobKind = 'import' | 'pass1' | 'pass2' | 'pass3' | 'finalize'` ; `interface Job { id: string; runId: string | null; campaignId: string; kind: JobKind; phase: number; params: unknown; attempts: number }` ; `interface NewJob { runId: string | null; campaignId: string; kind: JobKind; phase: number; params: unknown }`
  `enqueue(db: Pool | PoolClient, jobs: NewJob[]): Promise<void>` ;
  `claimNext(pool: Pool, workerId: string, leaseSeconds: number, maxAttempts: number): Promise<Job | null>` (claim = `queued` OU `running` à lease expirée ; incrémente `attempts` ; un job à lease expirée et `attempts ≥ maxAttempts` passe `failed` ; **barrière** : un job d'un run n'est claimable que si aucun job du même run de `phase` inférieure n'est non terminal) ;
  `heartbeat(pool, jobId: string, workerId: string, leaseSeconds: number): Promise<boolean>` (false si lease perdue) ;
  `complete(pool, jobId, workerId): Promise<void>` ; `fail(pool, jobId, workerId, error: string, maxAttempts: number): Promise<void>` (→ `queued` ou `failed`).

- [ ] **Step 1: Tests** : 8 claimers concurrents sur 100 jobs → chaque job claimé exactement une fois ; lease expirée → job reclaimé par un autre worker et `attempts === 2` ; job de phase 2 non claimable tant qu'un job de phase 1 du même run est `queued|running` ; job `failed` (terminal) lève la barrière ; `heartbeat` d'un worker non titulaire → `false`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/db test -- jobs` — Expected: FAIL.
- [ ] **Step 3:** Implémenter avec une requête `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING`.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(db): file de jobs avec leases et phases`.

### Task 6: Runtime worker (`apps/worker`)

**Files:**
- Create: `apps/worker/src/runtime.ts`, `apps/worker/src/main.ts`
- Test: `apps/worker/src/runtime.test.ts`

**Interfaces:**
- Consumes: `claimNext`, `heartbeat`, `complete`, `fail` (Task 5).
- Produces: `interface JobContext { pool: Pool; logger: Logger; workerId: string }` ; `type Handler = (ctx: JobContext, job: Job) => Promise<void>` ; `runWorker(opts: { pool: Pool; handlers: Partial<Record<JobKind, Handler>>; concurrency: number; leaseSeconds: number; maxAttempts: number; pollMs: number; signal: AbortSignal }): Promise<void>` (heartbeat périodique à `leaseSeconds/3`, arrêt propre : n'accepte plus de job sur `signal`, termine les jobs en cours).

- [ ] **Step 1: Tests** (handler factice) : handler qui jette → job `queued` puis `failed` à `maxAttempts` ; abort pendant un job → le job se termine, `runWorker` résout, aucun nouveau job claimé ; concurrence 3 → jamais plus de 3 handlers simultanés.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; `main.ts` branche SIGTERM/SIGINT sur l'`AbortController` et lit la config depuis l'environnement.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(worker): runtime de workers`.

### Task 7: Profils de source et parsing en streaming (`packages/ingest`)

**Files:**
- Create: `packages/ingest/src/profile.ts`, `packages/ingest/src/parse.ts`, `packages/ingest/src/presets.ts`, `packages/ingest/src/normalizeRow.ts`
- Test: `packages/ingest/src/parse.test.ts`, `packages/ingest/src/normalizeRow.test.ts`, fixtures `packages/ingest/fixtures/*.csv|ndjson`

**Interfaces:**
- Consumes: fonctions de normalisation (Task 2).
- Produces: `sourceProfileSchema` (zod) + `type SourceProfile = { name: string; format: 'csv' | 'json' | 'ndjson'; csv?: { delimiter: string; hasHeader: boolean; encoding: 'utf-8' | 'latin1' }; columns: { externalId?: string; amount: string; currency?: string; bookedOn: string; reference?: string; counterparty?: string; label?: string }; defaultCurrency?: string; dateFormat: …; decimalSeparator: '.' | ','; thousandSeparator?: string; signConvention: 'as-is' | 'invert' }` ;
  `presets: { csvFr: SourceProfile; csvUs: SourceProfile; ndjson: SourceProfile }` ;
  `parseRecords(input: Readable, profile: SourceProfile): AsyncIterable<{ rowNumber: number; record: Record<string, string> }>` (pas de bufferisation du fichier) ;
  `normalizeRow(record: Record<string, string>, profile: SourceProfile, side: Side): { ok: true; tx: NormalizedTx } | { ok: false; error: string }` (champ manquant ou invalide → `ok:false`, jamais d'exception).

- [ ] **Step 1: Tests** : fixture CSV avec BOM + CRLF + champ entre guillemets contenant `\n` + `;` → les N enregistrements attendus, `rowNumber` correct ; JSON tableau et NDJSON → mêmes enregistrements ; `normalizeRow` avec montant `abc` → `{ ok:false }` ; `signConvention:'invert'` inverse le signe ; `csvFr` sur `1 234,56;EUR;31.12.2025` → `amountMinor 123456n`, `bookedOn '2025-12-31'`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/ingest test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter avec `csv-parse` (option `bom: true`) et `stream-json` (`StreamArray`) ; NDJSON par découpage de lignes.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(ingest): profils de source et parsing streaming`.

### Task 8: Pipeline d'import avec checkpoint (`packages/ingest`, `apps/worker`)

**Files:**
- Create: `packages/ingest/src/importFile.ts`, `apps/worker/src/handlers/import.ts`
- Test: `packages/ingest/src/importFile.test.ts`

**Interfaces:**
- Consumes: `parseRecords`, `normalizeRow` (Task 7), tables `imports`, `import_errors`, `transactions` (Task 4), `Handler` (Task 6).
- Produces: `importFile(pool: Pool, opts: { importId: string; filePath: string; profile: SourceProfile; batchSize: number }): Promise<{ inserted: number; errors: number; skippedAlreadyCommitted: number }>` — par lot, **une transaction** contient `COPY` vers `transactions` (via `pg-copy-streams`), insertion des `import_errors` du lot et mise à jour de `imports.rows_committed` ; à la reprise, saute les `rows_committed` premières lignes. `sha256` calculé au dépôt du fichier, collision `(campaign_id, side, sha256)` → erreur `DuplicateImportError`. Handler `import` : charge l'import et le profil, appelle `importFile`, fixe `imports.status = 'done'`.
  Choix du plan : COPY direct de lignes déjà normalisées vers `transactions` (pas de table de staging), la validation étant faite en amont dans `normalizeRow`.

- [ ] **Step 1: Tests** (`withTestDb`) : fichier de 10 000 lignes dont 50 invalides → `inserted 9950`, `errors 50`, lignes d'erreur avec `row_number` et message ; import interrompu (lever après 3 lots) puis repris → total 10 000 lignes sans doublon (`COUNT(*)`), `skippedAlreadyCommitted > 0` ; même fichier déposé deux fois sur la même campagne et le même côté → `DuplicateImportError` ; RSS mesurée avant/après un fichier de 500k lignes : delta < 150 Mo.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/ingest test -- importFile` — Expected: FAIL.
- [ ] **Step 3:** Implémenter.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(ingest): import streaming avec reprise`.

### Task 9: Générateur synthétique et vérité terrain (`packages/bench`)

**Files:**
- Create: `packages/bench/src/generate.ts`, `packages/bench/src/truth.ts`, `packages/bench/src/cli.ts`
- Test: `packages/bench/src/generate.test.ts`

**Interfaces:**
- Produces: `interface GenConfig { seed: number; total: number /* lignes totales, 2 côtés */; mix: { exact: number; amountDiff: number; dateShift: number; fuzzyLabel: number; oneToMany: number; duplicate: number; orphanLedger: number; orphanBank: number } /* fractions sommant à 1 */; currencies: string[] }`
  `generateDataset(cfg: GenConfig, outDir: string): Promise<{ ledgerPath: string; bankPath: string; truthPath: string; counts: Record<string, number> }>` — écrit en streaming deux CSV (profil `csvFr`) et `truth.csv` (`ledger_external_id, bank_external_id, category`), déterministe pour un `seed` donné. Mix par défaut `defaultMix` exporté (réaliste : dominé par exact mais ≥ 25 % de cas non triviaux).

- [ ] **Step 1: Tests** : même `seed` → fichiers identiques octet pour octet ; `counts` conforme au `mix` (±1 ligne) ; `total = 20 000` → lignes ledger + bank = 20 000 ; mémoire du générateur plate (RSS delta < 100 Mo à `total = 500 000`) ; le mix par défaut contient ≥ 25 % hors `exact`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/bench test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter avec un PRNG à seed (mulberry32) ; libellés bruités par substitutions/typos/troncatures contrôlées.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(bench): générateur synthétique avec vérité terrain`.

### Task 10: Campagnes, runs et planification des jobs

**Files:**
- Create: `packages/db/src/campaigns.ts`, `packages/db/src/planner.ts`
- Test: `packages/db/src/campaigns.test.ts`, `packages/db/src/planner.test.ts`

**Interfaces:**
- Consumes: `RuleSet` (Task 3), `enqueue` (Task 5).
- Produces: `createCampaign(pool, input: { name: string; ruleSet?: RuleSet }): Promise<{ id: string }>` ;
  `transitionCampaign(current: CampaignStatus, event: 'imports_done' | 'run_started' | 'run_completed' | 'run_partial' | 'run_failed' | 'relaunch'): CampaignStatus` (pure ; transitions invalides → throw) ;
  `startRun(pool, campaignId: string): Promise<{ runId: string }>` (fige `rule_snapshot`, planifie via `planJobs`, refuse si un run est déjà actif) ;
  `planJobs(runId: string, campaignId: string, rules: RuleSet): NewJob[]` : phase 1 = un `pass1` par bucket ; phase 2 = `pass2` mois pairs, phase 3 = `pass2` mois impairs ; phases 4 et 5 = `pass3` mois pairs puis impairs (marge de lecture ±`dateWindowDays` < 28 jours, donc aucun chevauchement dans une même phase) ; phase 6 = un `finalize`. Les mois proviennent de `SELECT DISTINCT date_trunc('month', booked_on)` de la campagne.
  `refreshRunStatus(pool, runId): Promise<'completed' | 'partial' | 'failed'>` (après `finalize` : `partial` si un job `failed`).

- [ ] **Step 1: Tests** : table de transitions complète (valides OK, `completed → running` sans `relaunch` throw) ; `startRun` deux fois → second appel rejeté ; `planJobs` sur 2 mois adjacents → les 2 jobs `pass3` sont dans des phases différentes ; snapshot de règles inchangé après modification du rule set de la campagne.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/db test -- campaigns planner` — Expected: FAIL.
- [ ] **Step 3:** Implémenter.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(db): campagnes, runs et planificateur`.

### Task 11: Passe 1 — exact en SQL (`apps/worker`)

**Files:**
- Create: `apps/worker/src/passes/pass1.ts`, `packages/db/migrations/002_pass_indexes.sql` (index prouvés par `EXPLAIN`)
- Test: `apps/worker/src/passes/pass1.test.ts`

**Interfaces:**
- Consumes: `JobContext`, `Job` (Tasks 5-6), `RuleSet` (snapshot du run).
- Produces: `runPass1(ctx: JobContext, job: Job): Promise<{ matched: number }>` avec `job.params = { bucket: number }` ; handler enregistré pour `pass1`. Clé : `(currency, amount_minor, reference_norm, booked_on)` avec `reference_norm <> ''` ; appariement ordinal déterministe `row_number() OVER (PARTITION BY clé ORDER BY id)` entre côtés ; excédent non apparié laissé au résidu. Insère `matches(pass=1, score=1, status='auto', job_id)` + `match_items`. Début de job : supprime les matches de ce `job_id`.

- [ ] **Step 1: Tests** : 1 ledger + 1 bank identiques → 1 match ; 3 ledger et 2 bank même clé → 2 matches, 1 ledger résiduel ; références vides des deux côtés avec mêmes montant/date → 0 match ; job rejoué deux fois → mêmes lignes en base, aucune violation d'unicité ; deux buckets traités en parallèle → aucun conflit.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test -- pass1` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; ajouter l'index que l'`EXPLAIN` justifie (consigner le plan dans `docs/ARCHITECTURE.md`).
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(worker): passe 1 exacte`.

### Task 12: Passe 2 — tolérances en SQL

**Files:**
- Create: `apps/worker/src/passes/pass2.ts`
- Test: `apps/worker/src/passes/pass2.test.ts`

**Interfaces:**
- Produces: `runPass2(ctx: JobContext, job: Job): Promise<{ matched: number }>` avec `job.params = { month: string /* YYYY-MM-01 */ }`. Candidats : même devise, `reference_norm` non vide et égale, `|Δmontant| ≤ max(amountAbsMinor, amountPct·montant)`, `|Δdate| ≤ dateWindowDays`, côté bank lu avec marge ±`dateWindowDays` autour du mois du job. Apparie uniquement les **meilleures mutuelles uniques** ; score 0.9 (match `auto`) ; non apparié → résidu. Transactions déjà actives en match exclues.

- [ ] **Step 1: Tests** : écart de montant 50 minor (≤ 100) et 2 jours → match ; écart 150 minor → pas de match ; deux ledger candidats pour une même bank → aucun match (ambigu, laissé à la passe 3) ; bank dans le mois suivant à 1 jour du bord → match depuis le job du mois précédent ; références vides → aucun match ; rejeu idempotent.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test -- pass2` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; vérifier avec `EXPLAIN` qu'aucun scan séquentiel complet n'est utilisé.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(worker): passe 2 tolérances`.

### Task 13: Passe 3 — flou en TS (streaming)

**Files:**
- Create: `apps/worker/src/passes/pass3.ts`, `apps/worker/src/passes/assign.ts`
- Test: `apps/worker/src/passes/pass3.test.ts`, `apps/worker/src/passes/assign.test.ts`

**Interfaces:**
- Consumes: `scoreCandidate`, `RuleSet.passes.fuzzy` (Task 3).
- Produces: `runPass3(ctx: JobContext, job: Job): Promise<{ auto: number; proposed: number; ambiguous: number; oversizedBlocks: number }>` avec `job.params = { month: string }`. Lit le résidu ledger du mois par curseur ordonné `(currency, booked_on, id)` et les candidats bank dans la fenêtre glissante (marge ±`dateWindowDays`) ; au plus `maxBlockSize` candidats par ligne, dépassement → compté dans `oversizedBlocks` + anomalie `ambiguous`.
  `assignBlock(candidates: ScoredPair[], cfg): { chosen: ScoredPair[]; ambiguous: ScoredPair[][] }` (pure) : glouton par score décroissant, départage par `id` ; si les deux meilleurs candidats d'une ligne diffèrent de moins de `ambiguityDelta` → ambigu, rien d'accepté.
  1:N / N:1 : `findGroupMatch(target: NormalizedTx, pool: NormalizedTx[], maxGroupSize: number): NormalizedTx[] | null` (somme exacte de 2..`maxGroupSize` lignes même devise/contrepartie/fenêtre de date ; plusieurs combinaisons valides → `null` + ambigu).
  Statut : score ≥ `autoAcceptScore` → `auto`, ≥ `proposeScore` → `proposed`, sinon rien. Job rejoué : efface ses sorties (`job_id`).

- [ ] **Step 1: Tests** (`assign`, pur) : deux paires à 0.96 et 0.94 pour la même ligne → ambigu (écart 0.02 < 0.05) ; 0.96 vs 0.80 → choisi ; égalité parfaite → départage par id le plus bas ; `findGroupMatch` avec 3 lignes 10+20+30 pour cible 60 → les 3 ; deux combinaisons possibles → `null`. (`pass3`, DB) : libellé bruité mais montant/date/contrepartie identiques → `auto` ; références/libellés/contreparties vides des deux côtés avec seul le montant égal → score < `proposeScore`, aucun match ; mémoire : RSS delta < 200 Mo sur 200k lignes de résidu ; rejeu idempotent ; deux mois pairs en parallèle → pas de conflit.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test -- pass3 assign` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; algorithme d'affectation glouton déterministe (hongrois non retenu).
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(worker): passe 3 floue`.

### Task 14: Finalisation — anomalies et statistiques

**Files:**
- Create: `apps/worker/src/passes/finalize.ts`, `packages/db/src/reports.ts`
- Test: `apps/worker/src/passes/finalize.test.ts`, `packages/db/src/reports.test.ts`

**Interfaces:**
- Produces: `runFinalize(ctx: JobContext, job: Job): Promise<void>` : crée les anomalies `orphan_ledger | orphan_bank` (transactions sans match actif), `duplicate` (même `dedup_key` ≥ 2 fois dans un côté), `amount_diff` / `date_gap` (matches acceptés dont les écarts ≠ 0), `currency_diff` (même `reference_norm` non vide + même montant + dates compatibles, devises différentes, non appariés), `ambiguous` (issues de la passe 3), puis `refreshRunStatus`. Écrit `run_stats(run_id, imported, matched, unmatched, anomalies, match_rate, duration_ms)`.
  `getReport(pool, campaignId: string): Promise<{ imported: number; matched: number; unmatched: number; anomalies: Record<AnomalyType, number>; matchRate: number; durationMs: number | null }>` — `matchRate = 0` si `imported === 0`.

- [ ] **Step 1: Tests** : jeu minimal couvrant chaque type d'anomalie → comptages exacts ; campagne vide ou avec un seul côté → `matchRate === 0` (jamais `NaN`), pas d'exception ; job `failed` dans le run → run `partial` ; finalize rejoué → pas d'anomalies dupliquées.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test -- finalize` — Expected: FAIL.
- [ ] **Step 3:** Implémenter en SQL set-based.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat: anomalies, statistiques et rapports`.

### Task 15: Revue manuelle et relance

**Files:**
- Create: `packages/db/src/review.ts`
- Test: `packages/db/src/review.test.ts`

**Interfaces:**
- Produces: `validateMatch(pool, matchId: string): Promise<void>` (`proposed → validated`) ; `rejectMatch(pool, matchId: string): Promise<void>` (`→ rejected`, `match_items.active = false`, transactions de nouveau disponibles) ; `resolveAnomaly(pool, anomalyId: string, resolution: 'accepted' | 'dismissed', note?: string): Promise<void>` ; `relaunchCampaign(pool, campaignId: string): Promise<{ runId: string }>` (supprime les matches non `validated`/anomalies ouvertes du dernier run, conserve les `validated` et leurs transactions exclues du nouveau run, puis `startRun`).

- [ ] **Step 1: Tests** : valider un match `proposed` ; rejeter un match libère ses transactions pour un rematch ; relance après run complet → matches `validated` conservés, aucune transaction dans deux matches actifs, nouveau `runId` ; valider un match `rejected` → erreur.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/db test -- review` — Expected: FAIL.
- [ ] **Step 3:** Implémenter.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(db): revue manuelle et relance`.

### Task 16: API HTTP (`apps/api`)

**Files:**
- Create: `apps/api/src/server.ts`, `apps/api/src/routes/{profiles,campaigns,imports,runs,matches,anomalies,reports,transactions}.ts`
- Test: `apps/api/src/server.test.ts`

**Interfaces:**
- Consumes: modules `packages/db` (Tasks 4-5, 10, 14-15), `ingest`.
- Produces: `buildServer(deps: { pool: Pool; uploadDir: string }): FastifyInstance` ; routes (schémas zod, OpenAPI sur `/docs`) : `GET/POST /profiles` ; `GET/POST /campaigns`, `GET /campaigns/:id` ; `POST /campaigns/:id/imports?side=` (multipart en streaming vers disque, calcul sha256, crée `imports` + job `import`) ; `GET /campaigns/:id/imports` ; `POST /campaigns/:id/runs`, `POST /campaigns/:id/relaunch` ; `GET /runs/:id/progress` (SSE : jobs done/total par phase) ; `GET /campaigns/:id/matches?status=&cursor=`, `POST /matches/:id/validate|reject` ; `GET /campaigns/:id/anomalies?type=&cursor=`, `POST /anomalies/:id/resolve` ; `GET /campaigns/:id/transactions?side=&matched=&cursor=` ; `GET /campaigns/:id/report` ; `GET /campaigns/:id/export?format=csv|json` (flux depuis curseur serveur). Pagination keyset (`cursor` = dernier `id`), `limit ≤ 500`.

- [ ] **Step 1: Tests** (`server.inject` + `withTestDb`) : parcours bout en bout (profil → campagne → upload ledger+bank → worker inline → run → rapport non vide) ; upload du même fichier → 409 ; `limit=10000` → 400 ; export CSV d'une campagne de 50k lignes en moins de 100 Mo de RSS delta ; `report` d'une campagne vide → `matchRate: 0`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/api test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter.
- [ ] **Step 4:** Run — Expected: PASS. Commit `feat(api): API HTTP`.

### Task 17: Observabilité

**Files:**
- Create: `packages/db/src/observability.ts` (ou `packages/core/src/observability.ts`), `observability/prometheus.yml`, `observability/grafana/dashboards/reconcile.json`
- Modify: `apps/worker/src/runtime.ts`, handlers de passes, `apps/api/src/server.ts`, `docker-compose.yml`
- Test: `apps/worker/src/metrics.test.ts`

**Interfaces:**
- Produces: logger pino JSON avec champs `runId`, `jobId`, `kind` ; métriques prom-client : `reconcile_import_rows_total`, `reconcile_pass_duration_seconds{pass}`, `reconcile_pass_rows_resolved_total{pass}`, `reconcile_jobs_total{kind,status}`, `reconcile_job_queue_lag_seconds`, `process_resident_memory_bytes` (défaut) ; `GET /metrics` sur l'API et sur le worker (port configurable) ; spans OpenTelemetry autour de chaque job.

- [ ] **Step 1: Tests** : après exécution d'un job factice, `/metrics` du worker contient `reconcile_jobs_total{kind="pass1",status="done"} 1` ; une ligne de log d'un job contient `runId` et `jobId`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/worker test -- metrics` — Expected: FAIL.
- [ ] **Step 3:** Implémenter et provisionner le dashboard Grafana (lignes résolues par passe, durée par passe, RSS, lag).
- [ ] **Step 4:** Run — Expected: PASS ; `docker compose up -d` → Grafana répond sur `:3000`. Commit `feat: observabilité`.

### Task 18: Tests de justesse et de chaos

**Files:**
- Create: `packages/bench/src/accuracy.ts`, `packages/bench/src/chaos.ts`
- Test: `packages/bench/src/accuracy.test.ts`, `packages/bench/src/chaos.test.ts`

**Interfaces:**
- Produces: `evaluateAccuracy(pool, campaignId: string, truthPath: string): Promise<{ autoPrecision: number; recall: number; perCategory: Record<string, { precision: number; recall: number }> }>` (précision des matches `auto` ; rappel sur les paires de la vérité terrain) ;
  `runChaos(opts: { datasetDir: string; killAfterMs: number }): Promise<{ identical: boolean }>` : lance un run complet de référence, puis un second run avec un worker réel (processus enfant) tué par `SIGKILL` après `killAfterMs` et un second worker qui reprend ; compare l'ensemble `(ledger_id, bank_id, pass, status)` des matches.

- [ ] **Step 1: Tests** : dataset 100k (seed fixe) → `autoPrecision ≥ 0.99` ; `recall` ≥ plancher **mesuré à la première exécution puis figé dans le test** (choix du plan) ; chaos sur 100k → `identical === true` pour 3 valeurs de `killAfterMs` (pendant import, pendant passe 1, pendant passe 3).
- [ ] **Step 2:** Run `pnpm --filter @reconcile/bench test -- accuracy chaos` — Expected: FAIL.
- [ ] **Step 3:** Implémenter ; corriger le moteur si les seuils ne tiennent pas (ne jamais relâcher `autoPrecision`).
- [ ] **Step 4:** Run — Expected: PASS. Commit `test(bench): justesse et chaos`.

### Task 19: Harnais de benchmark et mesure de base à 1M

**Files:**
- Create: `packages/bench/src/benchmark.ts`, `packages/bench/src/hardware.ts`, `packages/bench/src/report.ts`, `config/postgres-bench.conf`
- Create: `docs/benchmarks/` (rapports)

**Interfaces:**
- Produces: commande `pnpm bench --size <100k|1m|10m> [--per-side]` : génère le dataset (Task 9) → import → run complet → `evaluateAccuracy` ; capture : débit d'import (lignes/s), durée et lignes résolues par passe, RSS pic par processus (échantillonnage), taille de base, `EXPLAIN (ANALYZE, BUFFERS)` des requêtes chaudes, précision/rappel ; `captureHardware(): { cpu: string; cores: number; ramGb: number; disk: string; postgresVersion: string; dockerLimits: string | null; pgSettings: Record<string,string> }` ; écrit `docs/benchmarks/<date>-<size>.md`.

- [ ] **Step 1:** Run `pnpm bench --size 100k` — Expected: rapport généré, précision/rappel présents, section matériel renseignée.
- [ ] **Step 2:** Run `pnpm bench --size 1m` — Expected: rapport complet. Si Docker pénalise l'I/O (comparer à un Postgres natif sur 1M), consigner la comparaison.
- [ ] **Step 3:** Fixer dans `docs/ARCHITECTURE.md` les budgets chiffrés (durée totale, RSS par processus) à partir de ces mesures et les poser en assertions du harnais (`--assert-budgets`).
- [ ] **Step 4:** Commit `feat(bench): harnais de benchmark et base 1M`.

### Task 20: Fondations UI (`apps/web`)

**Files:**
- Create: `apps/web/` (Vite + React + TanStack Query/Table/Router), `apps/web/src/api/client.ts`, `apps/web/src/shell/AppShell.tsx`
- Test: `apps/web/src/api/client.test.ts`

**Interfaces:**
- Consumes: routes de la Task 16.
- Produces: client typé (`listCampaigns`, `getCampaign`, `getProgress(runId): EventSource`, `listMatches(params)`, `validateMatch(id)`, …) ; `AppShell` (navigation : Vue globale, Sources & imports, Campagnes, Anomalies, Rapports).
- Processus obligatoire (règles utilisateur) : charger `get-ui-principle` avant le style, `get-ux-principle` avant le comportement ; garder le design system du produit (le choisir via `find-design-system` au démarrage de cette tâche, le consigner dans `docs/ARCHITECTURE.md`) ; fin de tâche : `get-review-rules`, `check-comprehension`, `inspect-spacing` sur le rendu, corriger critiques et sérieux.

- [ ] **Step 1: Tests** : le client sérialise `cursor`/`limit` ; une réponse 409 de l'upload devient une erreur typée `DuplicateImport`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/web test` — Expected: FAIL.
- [ ] **Step 3:** Implémenter client + shell.
- [ ] **Step 4:** Run tests — Expected: PASS ; `pnpm --filter @reconcile/web build` OK. Revue Better Design faite. Commit `feat(web): fondations UI`.

### Task 21: UI — sources, imports, campagnes, suivi live

**Files:**
- Create: `apps/web/src/pages/{Overview,Sources,CampaignNew,CampaignDetail}.tsx`
- Test: `apps/web/src/pages/CampaignDetail.test.tsx`

**Interfaces:**
- Consumes: client (Task 20).
- Produces: pages : vue globale (campagnes + taux de rapprochement), gestion des profils et upload (erreurs d'import visibles par ligne), création/configuration de campagne et rule set (validation = `ruleSetSchema`), suivi live via SSE (barre par phase, jobs en échec visibles, bouton relancer).

- [ ] **Step 1: Tests** (testing-library) : `CampaignDetail` rend la progression reçue par un `EventSource` factice (phase 3/6, 40 % jobs) ; rule set invalide (`dateWindowDays: 15`) → message d'erreur, soumission bloquée ; campagne sans transactions → états vides lisibles (pas de « NaN % »).
- [ ] **Step 2:** Run `pnpm --filter @reconcile/web test -- CampaignDetail` — Expected: FAIL.
- [ ] **Step 3:** Implémenter (principes UI/UX chargés, données d'exemple réalistes dans les stories).
- [ ] **Step 4:** Run — Expected: PASS ; revue Better Design sur les pages. Commit `feat(web): sources, campagnes, suivi`.

### Task 22: UI — explorateur, anomalies, rapports

**Files:**
- Create: `apps/web/src/pages/{Transactions,Anomalies,Reports}.tsx`, `apps/web/src/components/VirtualTable.tsx`
- Test: `apps/web/src/pages/Anomalies.test.tsx`

**Interfaces:**
- Produces: explorateur de transactions rapprochées/non rapprochées (table virtualisée, pagination keyset, filtres côté/statut/devise) ; file d'anomalies avec validation/rejet/résolution en un clic et raccourcis clavier ; rapports (compteurs, taux, temps d'exécution, export CSV/JSON via l'API, historique des campagnes).

- [ ] **Step 1: Tests** : valider un match appelle `POST /matches/:id/validate` et retire la ligne de la file ; table virtualisée avec 100 000 lignes simulées → moins de 100 nœuds DOM de lignes ; rapport vide → taux affiché `0 %`.
- [ ] **Step 2:** Run `pnpm --filter @reconcile/web test -- Anomalies` — Expected: FAIL.
- [ ] **Step 3:** Implémenter.
- [ ] **Step 4:** Run — Expected: PASS ; revue Better Design (`get-review-rules`, `check-comprehension`, `inspect-spacing`). Commit `feat(web): explorateur, anomalies, rapports`.

### Task 23: Benchmark officiel 10M et rapport

**Files:**
- Create: `docs/benchmarks/<date>-10m.md`, `docs/benchmarks/README.md`
- Modify: `README.md`, `docs/ARCHITECTURE.md`

- [ ] **Step 1:** Run `pnpm bench --size 10m --assert-budgets` (10M **au total**) sur le Mac, Docker ou Postgres natif selon la conclusion de la Task 19 — Expected: run complet, budgets respectés, précision/rappel ≥ planchers.
- [ ] **Step 2:** Run `runChaos` sur le dataset 10M avec `kill -9` en passe 3 — Expected: `identical === true`.
- [ ] **Step 3:** Si faisable sans dépasser les ressources du Mac, tenter `pnpm bench --size 10m --per-side` (objectif extensible) ; sinon documenter la limite mesurée (ressource saturée, valeur atteinte) sans l'embellir.
- [ ] **Step 4:** Rédiger le README (résultats, matériel, commande de reproduction, courbes par passe) ; commit `docs: benchmark officiel 10M`.
