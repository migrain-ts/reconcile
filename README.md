# Reconcile

Moteur de rapprochement bancaire. Il compare les transactions internes (grand livre, côté `ledger`)
et les relevés bancaires (côté `bank`), trouve les correspondances (1:1, 1:N, N:1), qualifie les
écarts (orphelins, doublons, écarts de montant, de devise ou de date, ambiguïtés) et laisse un humain
valider ou rejeter les propositions.

Le projet existe pour **prouver par des mesures reproductibles** que le moteur traite 10 millions de
transactions sur un poste de développement, avec une précision et un rappel mesurés contre une
vérité terrain, et des résultats identiques après un `kill -9` d'un worker. Ce README donne les
chiffres mesurés, leurs limites et les commandes pour les reproduire.

## Architecture en bref

Détail complet : [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Spécification :
[docs/superpowers/specs/2026-11-24-reconcile-design.md](docs/superpowers/specs/2026-11-24-reconcile-design.md).

Monorepo pnpm, TypeScript strict, PostgreSQL 17 comme unique source de vérité (y compris la file de
jobs) :

| paquet | rôle |
|---|---|
| `packages/core` | normalisation (montants en `bigint` d'unités mineures, jamais de flottants), règles (zod), scoring |
| `packages/db` | migrations SQL, file de jobs (`FOR UPDATE SKIP LOCKED`, lease + heartbeat), campagnes, runs, rapports |
| `packages/ingest` | import CSV/JSON/NDJSON en streaming, `COPY` par lots, checkpoint de reprise |
| `apps/worker` | processus workers : import, passes de matching, finalisation |
| `apps/api` | API Fastify (zod), SSE de progression, export |
| `apps/web` | SPA React + Vite (pilotage, revue, tables virtualisées) |
| `packages/bench` | générateur synthétique avec vérité terrain, évaluation de précision/rappel, chaos, benchmark |

Pipeline d'un run (une campagne = deux fichiers, un par côté) :

1. **Import** : lecture en flux, normalisation, `COPY` par lots de 20 000 lignes, checkpoint par lot.
2. **Passe 1, exact (SQL)** : clé (devise, montant, référence, date), parallélisée en 64 buckets
   (hash devise + montant) ; statut `auto`.
3. **Passe 2, tolérances (SQL)** : écart de montant et de date bornés, par mois ; une paire n'est
   acceptée (`auto`) que si chaque côté a exactement un candidat (R19), sinon le cas va en passe 3.
4. **Passe 3, flou (TypeScript)** : sur le résidu, en flux par curseur, fenêtres glissantes par
   devise et jour, score pondéré (montant, date, référence, contrepartie, libellé), groupes 1:N/N:1
   bornés (N ≤ 5). Deux candidats trop proches donnent une anomalie `ambiguous`, jamais une
   acceptation automatique. Avec les règles par défaut, ses correspondances sont `proposed` (revue humaine).
5. **Finalisation (SQL)** : anomalies du résidu (orphelins, doublons, écarts), `run_stats`.

Chaque job écrit dans une seule transaction et peut être rejoué (suppression par `job_id` puis
réinsertion) ; un index unique partiel interdit qu'une transaction soit dans deux correspondances actives.

## Lancer le projet

Prérequis : Node 22+, pnpm 10, Docker.

```sh
pnpm install
docker compose up -d postgres                # Postgres 17.11 de développement (127.0.0.1:5432 seulement)
# API (applique les migrations au démarrage), port 3000
DATABASE_URL=postgres://reconcile:reconcile@localhost:5432/reconcile UPLOAD_DIR=./uploads \
  CORS_ORIGIN=http://localhost:5173 pnpm --filter @reconcile/api start
# Worker (autant de processus que voulu)
DATABASE_URL=postgres://reconcile:reconcile@localhost:5432/reconcile pnpm --filter @reconcile/worker start
# Interface web, http://localhost:5173 (API attendue sur http://localhost:3000, VITE_API_URL sinon)
pnpm --filter @reconcile/web dev
# Optionnel : Prometheus (9090) et Grafana (3001)
docker compose up -d prometheus grafana
```

Tests : `pnpm test` (Docker requis : testcontainers), `pnpm typecheck`.

## Résultats mesurés

Machine : Apple M1 Max (10 cœurs), 32 Go de RAM, SSD interne. PostgreSQL 17.11 dans Docker Desktop
28.4 (VM : 10 CPU, 12,65 Gio, partagée avec les conteneurs d'autres projets), configuration
versionnée [`config/postgres-bench.conf`](config/postgres-bench.conf) : `shared_buffers 1GB`,
`effective_cache_size 3GB`, `work_mem 32MB`, `maintenance_work_mem 512MB`, `max_wal_size 8GB`,
`checkpoint_timeout 15min`, et rien d'autre (`fsync`, `synchronous_commit`, `full_page_writes`
restent à `on`). 4 processus workers x 1 slot. Chemin produit tel quel : index présents pendant
l'import, `ANALYZE` du produit seulement, pas de table `UNLOGGED`, pas d'astuce propre au benchmark.
Le jeu de données est synthétique, déterministe (graine 1) et accompagné de sa vérité terrain ; il
couvre toujours 731 jours, donc la densité (lignes par jour) croît avec la taille.

| | 100k | 1M | **10M** | 10M par côté (21M lignes) |
|---|---|---|---|---|
| rapport | [100k-t23](docs/benchmarks/2026-11-25-100k-t23.md) | [1m-t23](docs/benchmarks/2026-11-25-1m-t23.md) | [10m](docs/benchmarks/2026-11-25-10m.md) | [run 1](docs/benchmarks/2026-11-25-10m-per-side.md), [run 2](docs/benchmarks/2026-11-25-10m-per-side-run2.md) |
| durée totale (spawn des workers -> run terminé) | 5,7 s | 30,6 s | **6 min 27 s** | 25 min 4 s / 21 min 43 s |
| import (deux fichiers en parallèle, index présents) | 56 180 lignes/s | 82 665 lignes/s | **77 592 lignes/s** (2 min 9 s) | 64 072 / 63 534 lignes/s (5 min 30 s) |
| passe 1 / 2 / 3 / finalisation (fenêtre murale) | 0,5 / 0,5 / 2,1 / 0,7 s | 3,1 / 1,6 / 7,0 / 6,6 s | **34,9 / 21,9 / 115,1 / 84,7 s** | 66 / 47 / 848 / 210 s et 69 / 48 / 682 / 170 s |
| RSS pic d'un processus worker | 174 Mo | 216 Mo | **306 Mo** | 344 / 336 Mo |
| Postgres (pic mémoire du conteneur, cache inclus) | 0,8 Go | 0,9 Go | **5,1 Go** | 5,7 / 5,6 Go |
| taille de la base | 81 Mo | 692 Mo | **6,6 Go** | 14,0 Go |
| autoPrecision | 1,0000 | 1,0000 | **1,0000** (3 451 391 matches `auto`) | 1,0000 (7 244 779 `auto`) |
| rappel (tous statuts) / rappel `auto` | 0,9840 / 0,8148 | 0,9852 / 0,8131 | **0,9845 / 0,8121** | 0,9584 / 0,8118 |
| unités ambiguës acceptées en `auto` | 0 | 0 | **0** | 0 |
| jobs en échec / lease perdu | 0 / 0 | 0 / 0 | **0 / 0** | 0 / 0 |

Unités : toutes les tailles et mémoires sont en base 1024, telles que le harness les produit
(`pg_database_size`, `ps`, `docker stats` convertis) : Mo = Mio, Go = Gio.

Les budgets (`packages/bench/budgets.json`, `--assert-budgets`) ont été dérivés du premier run 10M
officiel ([10m-measure](docs/benchmarks/2026-11-25-10m-measure.md) : 6 min 19 s, 75 673 lignes/s,
RSS worker 273 Mo, mêmes précision et rappel), puis vérifiés par un second run, celui du tableau,
lancé avec `--assert-budgets` : tous respectés (durée <= 570 s, import >= 50 000 lignes/s, RSS
worker <= 360 Mo, autoPrecision >= 1, rappel >= 0,984, rappel auto >= 0,812, 0 ambiguë en auto).
Ce sont les deux seuls runs 10M officiels de cette tâche ; aucun n'a été écarté. Le run de référence
du test de chaos est un troisième run 10M sans incident (383 s, sans évaluation de précision). Entre
les deux runs officiels, la durée varie de 2 % et le RSS worker de 273 à 306 Mo : variation entre runs
(ordonnancement des jobs, GC, machine partagée ; charge moyenne 4 à 8, conteneurs d'autres projets
actifs), non attribuée plus précisément.

### Courbes par passe

Somme des durées de jobs (fenêtre murale entre parenthèses), 4 workers ; rapports 100k, 1M et 10M de
Task 23, 300k / 3M / 5M du balayage de Task 22b (`docs/benchmarks/sweep/`, même code moteur) :

| lignes | passe 1 | passe 2 | passe 3 | finalisation | total |
|---|---|---|---|---|---|
| 100k | 1,3 s (0,5) | 0,4 s (0,5) | 4,8 s (2,1) | 0,7 s | 5,7 s |
| 300k | 3,5 s (1,1) | 1,3 s (0,6) | 9,8 s (3,2) | 1,8 s | 10,8 s |
| 1M | 11,1 s (3,1) | 4,2 s (1,6) | 24,3 s (7,0) | 6,6 s | 30,6 s |
| 3M | 36,4 s (10,1) | 16,3 s (4,9) | 78,6 s (20,5) | 24,0 s | 96,1 s |
| 5M | 59,4 s (15,5) | 33,1 s (9,1) | 153,6 s (39,0) | 35,6 s | 2 min 42 s |
| 10M | 135,4 s (34,9) | 84,9 s (21,9) | 454,3 s (115,1) | 84,7 s | 6 min 27 s |

Entre 1M et 10M, la passe 1 et la finalisation croissent un peu plus vite que les données (x12 et
x13 pour x10 lignes) ; la passe 2 davantage (x20 en somme de jobs, x14 en mural), car ses candidats
dans la tolérance se multiplient aussi avec la densité. La passe 3 n'est plus linéaire au-delà de
~3M : exposant ln(t2/t1)/ln(n2/n1) de 0,7 entre 100k et 1M, 1,07 entre 1M et 3M, 1,31 entre 3M et 5M,
1,56 entre 5M et 10M, parce que le nombre de candidats par ligne grandit avec la densité (voir
« Limites »).

### Précision et rappel

`evaluateAccuracy` compare chaque correspondance active à la vérité terrain du générateur : une
correspondance est juste si ses ensembles d'ids `ledger` et `bank` sont exactement ceux d'une unité
de vérité appariable.

- **autoPrecision = 1,0000 à toutes les tailles** : aucune correspondance acceptée automatiquement
  n'est fausse, et aucune unité ambiguë n'est acceptée en `auto`. C'est l'anti-objectif principal du
  projet (ne jamais gagner de la vitesse en auto-acceptant de l'ambigu).
- **Rappel 0,984-0,985** : les unités manquées sont surtout des libellés flous (rappel `fuzzyLabel`
  0,90-0,91 ; à 100k, les 680 manquées ont toutes un vrai score sous le seuil de proposition 0,70,
  diagnostic non refait à 10M) et, à 10M, des groupes 1:N (rappel `oneToMany` 0,986).
- **Rappel `auto` 0,812-0,815** : ce n'est pas une perte. Les catégories `fuzzyLabel` et `oneToMany`
  ne sont jamais `auto` par conception (la passe 3 propose, un humain valide) ; toutes les unités
  `exact`, `amountDiff` et `dateShift` sont acceptées en `auto` à chaque taille (rappel auto 1 par
  catégorie). Le rappel auto vaut donc la part de ces trois catégories dans le jeu tiré au hasard :
  0,8148 à 100k, 0,8131 à 1M, 0,8121 à 10M.
- **Effet de la densité sur les propositions** : la précision des `proposed` passe de 1,0000 (100k) à
  0,9999 (1M) et 0,9982 (10M) : ~1 290 propositions fausses sur 733 934, surtout des groupes N:1 qui
  absorbent une ligne orpheline ou un doublon (2 198 unités orphelines touchées par une proposition,
  jamais par un `auto`). Ce sont des propositions soumises à revue, pas des acceptations.
- Le générateur est synthétique : le bruit sur les libellés est plus doux que de vrais relevés, donc
  le rappel `fuzzyLabel` en production peut être différent.

### Reprise après `kill -9` à 10M

[`docs/benchmarks/2026-11-25-10m-chaos.md`](docs/benchmarks/2026-11-25-10m-chaos.md) (`pnpm chaos-bench`) :
un run de référence sans incident, puis, sur une base neuve à chaque fois, le même run où un des 4
workers reçoit `SIGKILL` ; un worker de remplacement démarre et reprend les jobs du mort quand leur
lease (60 s) expire. Les résultats sont comparés par une empreinte sha256 des lignes triées de toutes
les correspondances (4 185 325) et de toutes les anomalies (2 064 886), calculée par Postgres en
flux, plus `run_stats` et les comptages.

| point de kill | job tenu par le worker tué | issue | identique à la référence |
|---|---|---|---|
| milieu de la passe 3 (sans hook de test) | job passe 3 en cours, transaction non validée | rejoué (tentative 2), run terminé en 448 s | **oui** |
| passe 1, après le `COMMIT` et avant `complete()` (hook de test : pause de 3 s dans cette fenêtre) | job passe 1 avec 45 008 correspondances déjà validées | rejoué (suppression par `job_id` puis réinsertion), run terminé en 470 s | **oui** |

Aucun job en échec, aucune violation d'unicité, aucun lease perdu ; chaque kill a touché sa fenêtre
dès la première tentative. Le point « kill pendant l'import » n'a été testé qu'à 100k (tests de
chaos, `pnpm test`), pas à 10M.

### Objectif extensible : 10M par côté (21M lignes)

`pnpm bench --size 10m --per-side` : 10 849 951 lignes `ledger` + 10 150 049 `bank`, même générateur,
donc une densité 2,1 fois celle du 10M au total. Lancé deux fois (aucune ressource saturée, chaque
run sous le plafond de 40 min fixé pour chaque étape) ; le second ajoute seulement au rapport le
décompte des causes d'anomalies de la passe 3. Pas de budget : objectif non bloquant.

- **Le run va au bout** : 25 min 4 s puis 21 min 43 s (écart dû à la passe 3, 848 s contre 682 s de
  mur, sur une machine partagée), 0 job en échec, base de 14,0 Go, Postgres à 5,7 Go au pic, RSS
  worker pic 344 Mo, soit 96 % du plafond de 360 Mo : c'est la ressource la plus proche de sa limite.
- **Mais les résultats changent de nature**, comme prévu en Task 22b : 365 621 lignes ont plus de
  `maxBlockSize` = 2 000 candidats et deviennent des anomalies `oversized_block` (non rapprochées,
  à revoir par un humain), et 47 208 cibles de groupe dépassent le plafond de groupe
  (`oversized_group`) ; s'y ajoutent 69 851 ambiguïtés (deux candidats trop proches). À 10M au total,
  aucun bloc ne dépassait le plafond (plus grand bloc : 1 117 candidats ; run de faisabilité Task 22b,
  non commité ; non re-mesuré dans les rapports officiels) et les
  anomalies `ambiguous` de toutes causes étaient 34 365 en tout (le décompte par cause n'existait pas
  encore). Le rappel tombe donc à 0,9584 (`fuzzyLabel` 0,777, `oneToMany` 0,797) et la précision des
  propositions à 0,9788. L'autoPrecision reste 1,0000 :
  la dégradation porte sur ce qui est proposé ou laissé en revue, jamais sur l'acceptation automatique.
- **La passe 3 devient le mur** : 45 à 56 min de temps de jobs (exposant 2,4 à 2,7 entre 10M et 21M),
  et `getReport` prend 9 à 10 s, la finalisation 3 à 3,5 min en une transaction (4,69 M anomalies,
  2,7 Go de WAL).
- Les deux runs donnent exactement les mêmes correspondances et anomalies (mêmes comptes, mêmes
  métriques de précision) : le moteur reste déterministe à cette échelle.

Conclusion honnête : 21M lignes passent sur ce Mac, mais avec les règles par défaut le moteur
n'est plus dans le même régime ; tenir cette densité demanderait un autre découpage des candidats
(ou un `maxBlockSize` revu, avec son coût en passe 3), ce qui n'a pas été fait.

## Reproduire

Prérequis, à vérifier avant de lancer :

1. Node 22+, pnpm 10, Docker, depuis un clone propre (le rapport marque un arbre modifié).
2. Mémoire de Docker Desktop réglée vers 12,65 Gio (limite de 13 Go dans les réglages) : c'est la
   valeur des mesures ; 6,28 Gio avaient été jugés trop justes pour 10M par extrapolation (Task 19,
   jamais essayé), et le minimum réel n'a pas été mesuré.
3. Disque libre : 10M au total ≈ 6,6 Gio de base + ≈ 1 Gio de jeu CSV ; 10M par côté ≈ 14 Gio de
   base + ≈ 2,7 Gio de WAL pendant la finalisation + ≈ 2 Gio de CSV (les jeux restent dans
   `packages/bench/.bench-data/`).
4. Pas d'autre charge lourde sur la machine pendant les runs (chaque rapport enregistre la charge).

```sh
pnpm install
docker compose up -d postgres-bench                    # Postgres 17.11 + config/postgres-bench.conf, 127.0.0.1:55432
pnpm bench --size 100k --assert-budgets                # ~20 s (génération du jeu, run, précision, EXPLAIN)
pnpm bench --size 1m --assert-budgets                  # ~1 min 30
pnpm bench --size 10m --assert-budgets                 # ~10 min : run ~6,5 min + génération, précision (~75 s), EXPLAIN (~2 min)
pnpm chaos-bench --size 10m --point pass3 --point pass1-post-commit   # ~30 min : run de référence + 2 runs avec kill -9
pnpm bench --size 10m --per-side                       # objectif extensible : run 22-25 min + ~5 min de mesures
docker compose stop postgres-bench
```

Chaque commande écrit son rapport (`.md` lisible et `.json` complet) dans `docs/benchmarks/` : SHA git
(et drapeau « arbre modifié »), ligne de commande, matériel, réglages Postgres, limites Docker,
charge machine avant/après, durées par job, RSS par processus, tailles de tables et d'index, plans
`EXPLAIN (ANALYZE, BUFFERS)` des requêtes chaudes rejouées avec leurs vrais paramètres, précision
par catégorie, budgets. Détails de lecture : [docs/benchmarks/README.md](docs/benchmarks/README.md).
Les chiffres dépendent de la machine : sur un autre poste, comparer les rapports plutôt que les
budgets (dérivés pour ce Mac précis).

## Limites connues

- **Passe 3 super-linéaire au-delà de ~3M lignes** (exposant 1,3 à 1,6) : le balayage des candidats
  d'une ligne reste proportionnel à la densité, même si le coûteux calcul de score est évité par une
  borne exacte (Task 22b). À 10M au total, c'est 2 min de mur ; une densité bien plus forte
  demanderait un autre découpage des candidats (par exemple par plages de montant ou par jetons).
- **`maxBlockSize` (2 000 candidats par ligne)** : à 10M au total, le plus grand bloc est de 1 117
  candidats (run de faisabilité Task 22b, non commité ; non re-mesuré dans les rapports officiels). À 10M par côté, 365 621 lignes dépassent le plafond et deviennent des
  anomalies `oversized_block` au lieu d'être rapprochées : les résultats changent de nature (voir
  plus haut).
- **`GET /campaigns/:id/report` coûte ~3 s à 10M** (`count(*)` de la campagne + jointure des
  correspondances actives, mesuré 3,0 s dans le rapport 10M). Pas de cache ni de compteurs
  maintenus : décision ouverte, documentée dans docs/ARCHITECTURE.md.
- **Liste des transactions filtrée sur une devise absente de la campagne : 6,9 s à 10M** (mesuré en
  Task 22b ; les deux
  plages d'index sont lues jusqu'au bout). L'interface propose une liste de devises codée en dur ;
  la dériver de la campagne supprime ce cas.
- **Finalisation en une seule transaction** : 85 s à 10M, 2,03 M anomalies insérées, 1,1 Go de WAL.
  Acceptable ici (pas de `statement_timeout`, lease renouvelé par heartbeat), à surveiller au-delà.
- **Machine partagée et bruitée** : d'autres conteneurs tournaient pendant toutes les mesures (charge
  moyenne 4 à 8 pendant les runs officiels, deux pointes brèves à ~20 : l'une juste après la fin du
  run 10M officiel, pendant l'évaluation et les `EXPLAIN`, l'autre pendant la passe 3 du premier run
  21M). Chaque rapport enregistre la charge avant et après ; deux runs 10M
  consécutifs diffèrent de 2 % en durée et de 33 Mo en RSS worker pic. Les budgets ajoutent une
  marge (x1,5 en temps, /1,5 en débit, x1,3 en RSS) mais un 10M n'en a qu'une mesure de référence.
- **Le RSS worker est le budget serré à 10M** : 306 Mo sur 360 Mo (85 %) dans le run officiel, +12 %
  entre deux runs identiques (273 puis 306 Mo), et il ne reste que +17,5 % de marge. Un échec isolé
  sur ce seul budget dans un `--assert-budgets` 10M doit être relancé avant d'être lu comme une
  régression.
- **Données synthétiques** : distribution des montants, bruit des libellés et proportions de
  catégories choisis par le générateur ; un jeu réel aura d'autres doublons, d'autres libellés et
  d'autres densités par jour.

## Ce qui est prouvé, ce qui ne l'est pas

Prouvé, sur cette machine, par les rapports commités :

- 10 millions de transactions au total (5,17 M `ledger` + 4,83 M `bank`) importées, rapprochées et
  qualifiées de bout en bout par le chemin produit, en 6 min 27 s, sans job en échec.
- Mémoire bornée par processus : RSS worker pic 306 Mo à 10M (174 Mo à 100k), sous le plafond de
  360 Mo ; aucun chargement complet en mémoire (curseurs et fenêtres glissantes).
- Aucune acceptation automatique fausse (autoPrecision 1,0000 sur 3,45 M matches `auto`), aucune
  unité ambiguë acceptée en `auto`, rappel 0,9845 mesuré contre la vérité terrain.
- Reprise sur panne à 10M : un `kill -9` d'un worker en pleine passe 3, puis juste après le `COMMIT`
  d'un job de passe 1, donne exactement les mêmes correspondances et anomalies qu'un run sans incident
  (empreintes identiques, aucun doublon, aucune perte).
- Reproductibilité : jeu déterministe, commande unique, rapports versionnés avec SHA, configuration
  et matériel ; budgets vérifiés par `--assert-budgets`.

Pas prouvé :

- 10M par côté « dans le même régime » : 21M lignes passent de bout en bout, mais 365 621 lignes
  dépassent `maxBlockSize` et le rappel tombe à 0,958 ; ce n'est donc pas une preuve à 20M au sens
  du 10M au total.
- Les performances sur un autre matériel, sur un Postgres natif à 10M (seul 1M a été comparé :
  Docker coûtait <= ~10 %), ou sur un serveur dédié.
- La justesse sur des données réelles : seules des données synthétiques avec vérité terrain ont été
  mesurées.
- La stabilité statistique des durées : chaque taille a 1 à 2 runs, pas une distribution.
- Le comportement de l'API et de l'interface sous charge concurrente à 10M (seuls les plans des
  requêtes de lecture ont été mesurés après le run).
- La relance (`POST /campaigns/:id/relaunch`) à 10M n'a jamais été mesurée : c'est une seule
  transaction HTTP synchrone qui supprime environ 4,2 M correspondances, 8,4 M `match_items` et 2 M
  anomalies sous le verrou de la campagne.
- L'export n'a pas d'instantané : le refus `409 campaign_running` n'est vérifié qu'au début du
  téléchargement. Une relance lancée pendant un téléchargement n'est pas bloquée ; les pages lues
  ensuite (pages de 5 000 correspondances, une requête chacune) voient le nouvel état, et le fichier
  peut alors mélanger deux états.
- L'arrêt propre : sur SIGTERM, le worker ne prend plus de job mais laisse finir le job en cours
  (les handlers ne reçoivent pas de signal d'arrêt) : un import (~2 min à 10M) ou une finalisation
  (~85 s) dépasse le délai habituel d'un orchestrateur (30 s avant SIGKILL) ; le SIGKILL force alors
  un rejeu, sûr (bail expiré, job idempotent), mais le travail en cours est refait.
- Les traces de l'API : aucune trace HTTP ni pg (OpenTelemetry démarré avec `instrumentations: []`,
  `packages/core/src/observability.ts`) ; seules les exécutions de jobs du worker ont des spans.
- L'historique des runs : `run_stats` est écrit à chaque finalisation, mais l'API n'expose que les
  campagnes et leur dernier run (`latestRun` : id et statut) ; ni `run_stats` ni la liste des runs
  (pas de `GET /campaigns/:id/runs`).
