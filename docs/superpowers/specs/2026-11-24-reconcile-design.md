# Reconcile — Design

Date : 2026-11-24 · Statut : brouillon, en attente de validation

## 1. Intention et pourquoi

Reconcile est un moteur de rapprochement bancaire : il compare transactions internes (grand livre) et relevés bancaires externes, trouve les correspondances, qualifie les écarts.

**Pourquoi** : projet vitrine d'un senior software engineer. Le but n'est pas seulement que ça marche, c'est de **prouver** par des mesures reproductibles que le moteur tient 10 millions de transactions, avec précision et reprise sur panne. Backend d'abord ; l'UI sert à piloter et relire.

## 2. Objectifs, non-objectifs, anti-objectifs

**Objectifs**
- Import CSV/JSON en streaming, mémoire bornée, validation et normalisation.
- Moteur de matching en passes (exact, tolérances, flou), score de confiance, 1:1 et 1:N/N:1.
- Détection d'anomalies (orphelins, doublons, écarts montant/devise/date, ambiguïtés).
- Campagnes par batch, progression, reprise après crash, relance.
- Validation/rejet manuel, rapports, export, historique.
- UI web couvrant le §3 du cahier des charges.
- Observabilité complète (logs, métriques, traces, progression).
- **Preuve de perf** : benchmark reproductible jusqu'à 10M, avec précision/rappel mesurés contre une vérité terrain.

**Non-objectifs** : multi-tenant, authentification/rôles, formats bancaires exotiques (ISO 20022 XML, MT940), matching par ML, PostgreSQL multi-nœuds, Kubernetes.

**Anti-objectifs** (échec même si « ça tourne »)
- Benchmark truqué : données triviales (100 % exact), ou chiffres sans précision/rappel.
- Perf obtenue en sacrifiant la justesse (auto-accepter des correspondances ambiguës).
- Tout charger en mémoire « parce que ça passe sur 100k ».
- Résultat différent après un crash par rapport à un run sans crash.

## 3. Contraintes

- TypeScript strict, PostgreSQL, tests reproductibles en local (Docker Compose).
- Mémoire bornée par processus, indépendante de la taille de la campagne.
- Idempotence : aucune transaction dans deux correspondances actives ; un job rejoué ne duplique rien.
- Montants en entiers (unités mineures), jamais de flottants.
- Déterminisme : mêmes données + mêmes règles = mêmes résultats (départage par id).

## 4. Approches considérées

- **A. Tout SQL, tout Postgres** : cohérent et simple, mais flou (`pg_trgm`) trop coûteux à grande échelle.
- **B. Pipeline en passes (retenue)** : file dans Postgres (`SKIP LOCKED`), workers TS ; passes 1-2 en SQL set-based, passe 3 (flou) en TS sur le résidu, en streaming par blocs. Chaque passe réduit le volume de la suivante ; courbes de perf lisibles par passe.
- **C. Postgres + Redis/BullMQ, matching en mémoire TS** : double source de vérité, pression mémoire à 10M, peu de SQL à montrer. Écartée.

Choix de l'utilisateur : **B**.

## 5. Architecture (décisions)

### 5.1 Monorepo (pnpm) — mes choix, à challenger
- `packages/core` : normalisation, règles, scoring (pur, testable).
- `packages/db` : migrations SQL (SQL-first, pas d'ORM sur les chemins chauds), requêtes.
- `apps/api` : Fastify + schémas zod, OpenAPI, SSE pour la progression.
- `apps/worker` : processus workers (import, matching, export).
- `apps/web` : React + Vite (SPA ; pas de SSR nécessaire), tables virtualisées, pagination keyset.
- `packages/bench` : générateur synthétique + harnais de benchmark.
- Docker Compose : Postgres, Prometheus, Grafana.

### 5.2 Modèle de données (cœur)
- `source_profiles` : mapping de colonnes, formats date/nombre, convention de signe. 3 presets livrés (CSV FR `;` virgule décimale, CSV US, JSON/NDJSON).
- `campaigns` (+ machine à états), `campaign_runs` (une exécution = un run, règles figées en snapshot).
- `imports` (rattaché à une campagne et un côté `ledger|bank`, sha256 du fichier, checkpoint) + `import_errors`.
- `transactions` : colonnes normalisées (`amount_minor bigint`, `currency`, `booked_on`, `reference_norm`, `counterparty_norm`, `label_norm`), `side`, `bucket` (hash de devise+montant), index adaptés par passe.
- `matches` (passe, score, statut `auto|proposed|validated|rejected`, version de règles) + `match_items` (1:1, 1:N, N:1). Index unique partiel sur `transaction_id` pour les matches actifs : verrou d'intégrité contre les doubles traitements.
- `anomalies` (type, transactions concernées, détails jsonb, statut).
- `jobs` (run, type, plage de bucket, statut, tentatives, lease, heartbeat).
- `rule_sets` versionnés : définition des passes, tolérances (montant abs/%, jours), poids, seuils (auto-acceptation, revue, rejet).

### 5.3 Pipeline de matching
1. **Passe 1 — exact (SQL)** : clé (devise, montant, référence normalisée, date). Parallélisée par `bucket` (les égalités exactes partagent le bucket : pas de conflit entre workers). Groupes à cardinalité inégale : appariement ordinal déterministe, excédent marqué doublon/ambigu.
2. **Passe 2 — tolérances (SQL)** : écart de montant/date configurable sur le résidu, avec blocking (devise + fenêtre de date).
3. **Passe 3 — flou (TS)** : sur le résidu, candidats par blocking, score pondéré (libellé, bénéficiaire, référence, écarts montant/date), 1:N/N:1 borné (somme de sous-ensembles, N ≤ 5, dans un bloc). Si les deux meilleurs scores sont proches : anomalie « ambiguë », pas d'auto-acceptation.
4. **Anomalies** dérivées du résidu final et des détections par passe.

### 5.4 Import
Flux lecture → parse → `COPY` vers table de staging par lots → insertion normalisée avec validation. Checkpoint par lot (reprise), erreurs de ligne dans `import_errors` sans bloquer l'import. Fichier déjà importé (sha256) détecté.

### 5.5 Reprise et résilience
Jobs avec lease + heartbeat ; un worker mort perd son lease, le job est repris. Chaque job écrit dans une seule transaction (ou delete+insert par job) : rejouable. Job poison → `failed` après N tentatives, le run continue (état `partial`). Arrêt propre sur SIGTERM. Relance = nouveau run ; les matches `validated` manuels sont conservés.

### 5.6 Observabilité
pino (logs JSON, corrélation run/job), métriques Prometheus (débit, durée et lignes résolues par passe, lag des jobs, RSS), traces OpenTelemetry, tableau Grafana fourni, progression temps réel via SSE.

### 5.7 Benchmark (la preuve)
- Générateur déterministe (seed) : proportions configurables d'exact, écarts montant/date/devise, libellés bruités, doublons, orphelins de chaque côté ; vérité terrain conservée.
- Échelle : 100k → 1M → 10M.
- Mesures : débit d'import, durée et lignes résolues par passe, RSS pic par processus, taille base, `EXPLAIN ANALYZE` des requêtes chaudes, **précision/rappel** vs vérité terrain.
- **Test de chaos** : `kill -9` d'un worker en plein run ; résultat final identique à un run sans panne.
- Commande unique reproductible ; rapport markdown publié dans le dépôt.
- Cibles chiffrées : fixées après la mesure de base à 1M (pas de chiffre inventé en amont). Contrainte ferme : RSS par processus plafonné, indépendant de la taille.

### 5.8 Tests
Unitaires + propriétés (fast-check) sur normalisation/scoring ; intégration sur vrai Postgres (testcontainers) ; test de justesse sur 100k en CI avec vérité terrain ; chaos ; benchmark hors CI.

### 5.9 UI
Pages : vue globale, sources/imports, campagnes (création/config), suivi live, explorateur de transactions, file d'anomalies/validation, rapports. Au moment de construire : workflow Better Design (design system, principes, revue) imposé par les règles utilisateur.

## 6. Documentation
`docs/ARCHITECTURE.md` maintenu à chaque étape (règle utilisateur) : fonctionnement interne et externe.

## 7. Laissé au builder
Choix de lib CSV/JSON streaming, outil de migration, algorithme exact d'affectation en passe 3 (glouton vs hongrois par bloc), index précis, taille des lots/buckets, blocking de la passe 2 (tolérances traversant les buckets : re-blocking sur le résidu, petit volume), séquencement (suggestion : fondations+import → générateur+bench tôt → passe 1 → jobs/reprise → passes 2-3 → anomalies/API → UI → benchmark final).

## 8. Décisions validées par l'utilisateur
1. **« 10M »** : 10M transactions au total (≈5M par côté) = objectif **requis**. 10M par côté (20M lignes) = objectif **extensible**.
2. **Benchmark** : **local uniquement, aucun cloud payant**. Le benchmark officiel (publié) tourne sur le Mac de l'utilisateur. Tout chiffre publié précise le matériel (CPU, RAM, disque, version Postgres, réglages, limites Docker).

Conséquences :
- Le 10M total doit tenir sur une machine de développement : budget RAM/disque à vérifier tôt (taille de base à 10M, ressources allouées à Docker Desktop, ou Postgres natif si Docker pénalise l'I/O).
- Le harnais reste portable (même commande ailleurs) mais aucune cible ne suppose du matériel serveur.
- L'objectif extensible (10M par source) est tenté seulement si le Mac le permet ; sinon documenté comme limite mesurée, sans l'embellir.
- La config Postgres du benchmark officiel est versionnée dans le dépôt.
