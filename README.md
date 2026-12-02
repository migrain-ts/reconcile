# Reconcile

Bank reconciliation engine. It compares internal transactions (general ledger, the `ledger` side)
with bank statements (the `bank` side), finds matches (1:1, 1:N, N:1), classifies the
differences (orphans, duplicates, amount, currency or date mismatches, ambiguities) and lets a human
accept or reject the proposals.

The project exists to **prove with reproducible measurements** that the engine processes 10 million
transactions on a developer machine, with precision and recall measured against a ground truth, and
identical results after a `kill -9` of a worker. This README gives the measured figures, their
limits and the commands to reproduce them.

> The linked design documents and benchmark reports under `docs/` are written in French.

## Architecture at a glance

Full detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Specification:
[docs/superpowers/specs/2026-11-24-reconcile-design.md](docs/superpowers/specs/2026-11-24-reconcile-design.md).

pnpm monorepo, strict TypeScript, PostgreSQL 17 as the single source of truth (including the job
queue):

| package | role |
|---|---|
| `packages/core` | normalization (amounts as `bigint` minor units, never floats), rules (zod), scoring |
| `packages/db` | SQL migrations, job queue (`FOR UPDATE SKIP LOCKED`, lease + heartbeat), campaigns, runs, reports |
| `packages/ingest` | streaming CSV/JSON/NDJSON import, batched `COPY`, resume checkpoint |
| `apps/worker` | worker processes: import, matching passes, finalization |
| `apps/api` | Fastify API (zod), progress over SSE, export |
| `apps/web` | React + Vite SPA (control, review, virtualized tables) |
| `packages/bench` | synthetic generator with ground truth, precision/recall evaluation, chaos, benchmark |

Pipeline of a run (one campaign = two files, one per side):

1. **Import**: streamed reading, normalization, `COPY` in batches of 20,000 rows, one checkpoint per batch.
2. **Pass 1, exact (SQL)**: key (currency, amount, reference, date), parallelized over 64 buckets
   (hash of currency + amount); status `auto`.
3. **Pass 2, tolerances (SQL)**: bounded amount and date gaps, per month; a pair is accepted
   (`auto`) only if each side has exactly one candidate (R19), otherwise the case goes to pass 3.
4. **Pass 3, fuzzy (TypeScript)**: on the residue, streamed with a cursor, sliding windows per
   currency and day, weighted score (amount, date, reference, counterparty, label), bounded 1:N/N:1
   groups (N ≤ 5). Two candidates that are too close produce an `ambiguous` anomaly, never an
   automatic acceptance. With the default rules, its matches are `proposed` (human review).
5. **Finalization (SQL)**: residue anomalies (orphans, duplicates, gaps), `run_stats`.

Each job writes in a single transaction and can be replayed (delete by `job_id`, then
reinsert); a partial unique index forbids a transaction from being in two active matches.

## Run the project

Prerequisites: Node 22+, pnpm 10, Docker.

```sh
pnpm install
docker compose up -d postgres                # development Postgres 17.11 (127.0.0.1:5432 only)
# API (applies migrations at startup), port 3000
DATABASE_URL=postgres://reconcile:reconcile@localhost:5432/reconcile UPLOAD_DIR=./uploads \
  CORS_ORIGIN=http://localhost:5173 pnpm --filter @reconcile/api start
# Worker (as many processes as you like)
DATABASE_URL=postgres://reconcile:reconcile@localhost:5432/reconcile pnpm --filter @reconcile/worker start
# Web interface, http://localhost:5173 (API expected on http://localhost:3000, otherwise set VITE_API_URL)
pnpm --filter @reconcile/web dev
# Optional: Prometheus (9090) and Grafana (3001)
docker compose up -d prometheus grafana
```

Tests: `pnpm test` (Docker required: testcontainers), `pnpm typecheck`.

## Measured results

Machine: Apple M1 Max (10 cores), 32 GB RAM, internal SSD. PostgreSQL 17.11 in Docker Desktop
28.4 (VM: 10 CPUs, 12.65 GiB, shared with other projects' containers), versioned configuration
[`config/postgres-bench.conf`](config/postgres-bench.conf): `shared_buffers 1GB`,
`effective_cache_size 3GB`, `work_mem 32MB`, `maintenance_work_mem 512MB`, `max_wal_size 8GB`,
`checkpoint_timeout 15min`, and nothing else (`fsync`, `synchronous_commit`, `full_page_writes`
stay `on`). 4 worker processes x 1 slot. Product path as shipped: indexes present during
import, product `ANALYZE` only, no `UNLOGGED` table, no benchmark-specific tricks.
The dataset is synthetic, deterministic (seed 1) and comes with its ground truth; it
always spans 731 days, so density (rows per day) grows with size.

| | 100k | 1M | **10M** | 10M per side (21M rows) |
|---|---|---|---|---|
| report | [100k-t23](docs/benchmarks/2026-11-25-100k-t23.md) | [1m-t23](docs/benchmarks/2026-11-25-1m-t23.md) | [10m](docs/benchmarks/2026-11-25-10m.md) | [run 1](docs/benchmarks/2026-11-25-10m-per-side.md), [run 2](docs/benchmarks/2026-11-25-10m-per-side-run2.md) |
| total duration (workers spawned -> run finished) | 5.7 s | 30.6 s | **6 min 27 s** | 25 min 4 s / 21 min 43 s |
| import (two files in parallel, indexes present) | 56,180 rows/s | 82,665 rows/s | **77,592 rows/s** (2 min 9 s) | 64,072 / 63,534 rows/s (5 min 30 s) |
| pass 1 / 2 / 3 / finalization (wall-clock window) | 0.5 / 0.5 / 2.1 / 0.7 s | 3.1 / 1.6 / 7.0 / 6.6 s | **34.9 / 21.9 / 115.1 / 84.7 s** | 66 / 47 / 848 / 210 s and 69 / 48 / 682 / 170 s |
| peak RSS of one worker process | 174 MiB | 216 MiB | **306 MiB** | 344 / 336 MiB |
| Postgres (container memory peak, cache included) | 0.8 GiB | 0.9 GiB | **5.1 GiB** | 5.7 / 5.6 GiB |
| database size | 81 MiB | 692 MiB | **6.6 GiB** | 14.0 GiB |
| autoPrecision | 1.0000 | 1.0000 | **1.0000** (3,451,391 `auto` matches) | 1.0000 (7,244,779 `auto`) |
| recall (all statuses) / `auto` recall | 0.9840 / 0.8148 | 0.9852 / 0.8131 | **0.9845 / 0.8121** | 0.9584 / 0.8118 |
| ambiguous units accepted as `auto` | 0 | 0 | **0** | 0 |
| failed jobs / lost leases | 0 / 0 | 0 / 0 | **0 / 0** | 0 / 0 |

Units: all sizes and memory figures are base 1024, as the harness produces them
(`pg_database_size`, `ps`, `docker stats` converted): MB = MiB, GB = GiB.

The budgets (`packages/bench/budgets.json`, `--assert-budgets`) were derived from the first
official 10M run ([10m-measure](docs/benchmarks/2026-11-25-10m-measure.md): 6 min 19 s, 75,673 rows/s,
worker RSS 273 MiB, same precision and recall), then checked by a second run, the one in the table,
launched with `--assert-budgets`: all met (duration <= 570 s, import >= 50,000 rows/s, worker
RSS <= 360 MiB, autoPrecision >= 1, recall >= 0.984, auto recall >= 0.812, 0 ambiguous accepted as auto).
These are the only two official 10M runs of this task; none was discarded. The reference run
of the chaos test is a third, incident-free 10M run (383 s, without precision evaluation). Between
the two official runs, duration varies by 2% and worker RSS from 273 to 306 MiB: run-to-run
variation (job scheduling, GC, shared machine; load average 4 to 8, containers of other projects
active), not attributed more precisely.

### Per-pass curves

Sum of job durations (wall-clock window in parentheses), 4 workers; Task 23 reports for 100k, 1M and
10M, Task 22b sweep for 300k / 3M / 5M (`docs/benchmarks/sweep/`, same engine code):

| rows | pass 1 | pass 2 | pass 3 | finalization | total |
|---|---|---|---|---|---|
| 100k | 1.3 s (0.5) | 0.4 s (0.5) | 4.8 s (2.1) | 0.7 s | 5.7 s |
| 300k | 3.5 s (1.1) | 1.3 s (0.6) | 9.8 s (3.2) | 1.8 s | 10.8 s |
| 1M | 11.1 s (3.1) | 4.2 s (1.6) | 24.3 s (7.0) | 6.6 s | 30.6 s |
| 3M | 36.4 s (10.1) | 16.3 s (4.9) | 78.6 s (20.5) | 24.0 s | 96.1 s |
| 5M | 59.4 s (15.5) | 33.1 s (9.1) | 153.6 s (39.0) | 35.6 s | 2 min 42 s |
| 10M | 135.4 s (34.9) | 84.9 s (21.9) | 454.3 s (115.1) | 84.7 s | 6 min 27 s |

Between 1M and 10M, pass 1 and finalization grow slightly faster than the data (x12 and
x13 for x10 rows); pass 2 more so (x20 in job sum, x14 in wall-clock), because its candidates
within tolerance also multiply with density. Pass 3 is no longer linear beyond
~3M: exponent ln(t2/t1)/ln(n2/n1) of 0.7 between 100k and 1M, 1.07 between 1M and 3M, 1.31 between 3M and 5M,
1.56 between 5M and 10M, because the number of candidates per row grows with density (see
"Known limits").

### Precision and recall

`evaluateAccuracy` compares each active match with the generator's ground truth: a
match is correct if its `ledger` and `bank` id sets are exactly those of a matchable truth
unit.

- **autoPrecision = 1.0000 at every size**: no automatically accepted match
  is wrong, and no ambiguous unit is accepted as `auto`. This is the project's main
  anti-goal (never gain speed by auto-accepting something ambiguous).
- **Recall 0.984-0.985**: the missed units are mostly fuzzy labels (`fuzzyLabel` recall
  0.90-0.91; at 100k, the 680 missed ones all have a real score below the proposal threshold 0.70,
  a diagnosis not redone at 10M) and, at 10M, 1:N groups (`oneToMany` recall 0.986).
- **`auto` recall 0.812-0.815**: this is not a loss. The `fuzzyLabel` and `oneToMany` categories
  are never `auto` by design (pass 3 proposes, a human validates); all `exact`, `amountDiff` and
  `dateShift` units are accepted as `auto` at every size (auto recall 1 per
  category). Auto recall therefore equals the share of these three categories in the randomly drawn set:
  0.8148 at 100k, 0.8131 at 1M, 0.8121 at 10M.
- **Effect of density on proposals**: `proposed` precision goes from 1.0000 (100k) to
  0.9999 (1M) and 0.9982 (10M): ~1,290 wrong proposals out of 733,934, mostly N:1 groups that
  absorb an orphan row or a duplicate (2,198 orphan units touched by a proposal,
  never by an `auto`). These are proposals submitted to review, not acceptances.
- The generator is synthetic: the label noise is milder than real statements, so
  `fuzzyLabel` recall in production may differ.

### Recovery after `kill -9` at 10M

[`docs/benchmarks/2026-11-25-10m-chaos.md`](docs/benchmarks/2026-11-25-10m-chaos.md) (`pnpm chaos-bench`):
an incident-free reference run, then, on a fresh database each time, the same run where one of the 4
workers receives `SIGKILL`; a replacement worker starts and takes over the dead worker's jobs when their
lease (60 s) expires. Results are compared with a sha256 fingerprint of the sorted rows of all
matches (4,185,325) and all anomalies (2,064,886), computed by Postgres as a
stream, plus `run_stats` and the counts.

| kill point | job held by the killed worker | outcome | identical to reference |
|---|---|---|---|
| middle of pass 3 (no test hook) | pass 3 job in progress, transaction not committed | replayed (attempt 2), run finished in 448 s | **yes** |
| pass 1, after the `COMMIT` and before `complete()` (test hook: 3 s pause in this window) | pass 1 job with 45,008 matches already committed | replayed (delete by `job_id`, then reinsert), run finished in 470 s | **yes** |

No failed job, no uniqueness violation, no lost lease; each kill hit its window
on the first attempt. The "kill during import" point was only tested at 100k (chaos
tests, `pnpm test`), not at 10M.

### Stretch goal: 10M per side (21M rows)

`pnpm bench --size 10m --per-side`: 10,849,951 `ledger` rows + 10,150,049 `bank`, same generator,
so a density 2.1 times that of the 10M total. Run twice (no resource saturated, each
run under the 40 min cap set for each step); the second only adds to the report the
count of pass 3 anomaly causes. No budget: non-blocking goal.

- **The run completes**: 25 min 4 s then 21 min 43 s (the gap comes from pass 3, 848 s versus 682 s of
  wall-clock, on a shared machine), 0 failed jobs, 14.0 GiB database, Postgres at 5.7 GiB peak, worker
  RSS peak 344 MiB, i.e. 96% of the 360 MiB cap: it is the resource closest to its limit.
- **But the results change in nature**, as predicted in Task 22b: 365,621 rows have more than
  `maxBlockSize` = 2,000 candidates and become `oversized_block` anomalies (unmatched,
  for a human to review), and 47,208 group targets exceed the group cap
  (`oversized_group`); 69,851 ambiguities are added (two candidates too close). At 10M total,
  no block exceeded the cap (largest block: 1,117 candidates; Task 22b feasibility run,
  not committed; not re-measured in the official reports) and
  `ambiguous` anomalies of all causes totalled 34,365 (the per-cause count did not exist
  yet). Recall therefore drops to 0.9584 (`fuzzyLabel` 0.777, `oneToMany` 0.797) and proposal precision
  to 0.9788. autoPrecision stays 1.0000:
  the degradation concerns what is proposed or left for review, never automatic acceptance.
- **Pass 3 becomes the wall**: 45 to 56 min of job time (exponent 2.4 to 2.7 between 10M and 21M),
  and `getReport` takes 9 to 10 s, finalization 3 to 3.5 min in one transaction (4.69 M anomalies,
  2.7 GiB of WAL).
- Both runs give exactly the same matches and anomalies (same counts, same
  precision metrics): the engine stays deterministic at this scale.

Honest conclusion: 21M rows go through on this Mac, but with the default rules the engine
is no longer in the same regime; holding this density would require a different partitioning of candidates
(or a revised `maxBlockSize`, with its cost in pass 3), which has not been done.

## Reproduce

Prerequisites, to check before running:

1. Node 22+, pnpm 10, Docker, from a clean clone (the report flags a modified tree).
2. Docker Desktop memory set to 12.65 GiB (13 GB limit in the settings): this is the
   value of the measurements; 6.28 GiB had been judged too tight for 10M by extrapolation (Task 19,
   never tried), and the real minimum was not measured.
3. Free disk: 10M total ≈ 6.6 GiB of database + ≈ 1 GiB of CSV dataset; 10M per side ≈ 14 GiB of
   database + ≈ 2.7 GiB of WAL during finalization + ≈ 2 GiB of CSV (datasets stay in
   `packages/bench/.bench-data/`).
4. No other heavy load on the machine during the runs (each report records the load).

```sh
pnpm install
docker compose up -d postgres-bench                    # Postgres 17.11 + config/postgres-bench.conf, 127.0.0.1:55432
pnpm bench --size 100k --assert-budgets                # ~20 s (dataset generation, run, precision, EXPLAIN)
pnpm bench --size 1m --assert-budgets                  # ~1 min 30
pnpm bench --size 10m --assert-budgets                 # ~10 min: run ~6.5 min + generation, precision (~75 s), EXPLAIN (~2 min)
pnpm chaos-bench --size 10m --point pass3 --point pass1-post-commit   # ~30 min: reference run + 2 runs with kill -9
pnpm bench --size 10m --per-side                       # stretch goal: 22-25 min run + ~5 min of measurements
docker compose stop postgres-bench
```

Each command writes its report (readable `.md` and full `.json`) to `docs/benchmarks/`: git SHA
(and "modified tree" flag), command line, hardware, Postgres settings, Docker limits,
machine load before/after, per-job durations, RSS per process, table and index sizes, and
`EXPLAIN (ANALYZE, BUFFERS)` plans of the hot queries replayed with their real parameters, precision
per category, budgets. Reading guide: [docs/benchmarks/README.md](docs/benchmarks/README.md).
The figures depend on the machine: on another machine, compare the reports rather than the
budgets (derived for this specific Mac).

## Known limits

- **Pass 3 is super-linear beyond ~3M rows** (exponent 1.3 to 1.6): scanning a row's
  candidates stays proportional to density, even though the costly score computation is avoided by an exact
  bound (Task 22b). At 10M total, that is 2 min of wall-clock; a much higher density
  would require a different partitioning of candidates (for example by amount ranges or tokens).
- **`maxBlockSize` (2,000 candidates per row)**: at 10M total, the largest block has 1,117
  candidates (Task 22b feasibility run, not committed; not re-measured in the official reports). At 10M per side, 365,621 rows exceed the cap and become
  `oversized_block` anomalies instead of being matched: the results change in nature (see
  above).
- **`GET /campaigns/:id/report` costs ~3 s at 10M** (`count(*)` of the campaign + join of the
  active matches, measured 3.0 s in the 10M report). No cache and no maintained counters:
  open decision, documented in docs/ARCHITECTURE.md.
- **Transaction list filtered on a currency absent from the campaign: 6.9 s at 10M** (measured in
  Task 22b; both
  index ranges are read to the end). The interface offers a hardcoded currency list;
  deriving it from the campaign removes this case.
- **Finalization in a single transaction**: 85 s at 10M, 2.03 M anomalies inserted, 1.1 GiB of WAL.
  Acceptable here (no `statement_timeout`, lease renewed by heartbeat), to watch beyond.
- **Shared, noisy machine**: other containers were running during all measurements (load
  average 4 to 8 during the official runs, two brief spikes at ~20: one right after the end of the
  official 10M run, during evaluation and `EXPLAIN`s, the other during pass 3 of the first
  21M run). Each report records the load before and after; two consecutive 10M runs
  differ by 2% in duration and 33 MiB in peak worker RSS. The budgets add a
  margin (x1.5 in time, /1.5 in throughput, x1.3 in RSS) but a 10M has only one reference measurement.
- **Worker RSS is the tight budget at 10M**: 306 MiB out of 360 MiB (85%) in the official run, +12%
  between two identical runs (273 then 306 MiB), leaving only a +17.5% margin. An isolated failure
  on this budget alone in a 10M `--assert-budgets` should be rerun before being read as a
  regression.
- **Synthetic data**: distribution of amounts, label noise and category proportions
  chosen by the generator; real data will have other duplicates, other labels and
  other per-day densities.

## What is proven, what is not

Proven, on this machine, by the committed reports:

- 10 million transactions in total (5.17 M `ledger` + 4.83 M `bank`) imported, matched and
  classified end to end through the product path, in 6 min 27 s, with no failed job.
- Bounded memory per process: peak worker RSS 306 MiB at 10M (174 MiB at 100k), under the
  360 MiB cap; no full load into memory (cursors and sliding windows).
- No wrong automatic acceptance (autoPrecision 1.0000 over 3.45 M `auto` matches), no ambiguous
  unit accepted as `auto`, recall 0.9845 measured against the ground truth.
- Crash recovery at 10M: a `kill -9` of a worker in the middle of pass 3, then right after the `COMMIT`
  of a pass 1 job, gives exactly the same matches and anomalies as an incident-free run
  (identical fingerprints, no duplicates, no losses).
- Reproducibility: deterministic dataset, single command, reports versioned with SHA, configuration
  and hardware; budgets verified by `--assert-budgets`.

Not proven:

- 10M per side "in the same regime": 21M rows go through end to end, but 365,621 rows
  exceed `maxBlockSize` and recall drops to 0.958; this is therefore not a 20M proof in the sense
  of the 10M total.
- Performance on other hardware, on a native Postgres at 10M (only 1M was compared:
  Docker cost <= ~10%), or on a dedicated server.
- Correctness on real data: only synthetic data with ground truth was
  measured.
- Statistical stability of the durations: each size has 1 to 2 runs, not a distribution.
- Behavior of the API and the interface under concurrent load at 10M (only the plans of the
  read queries were measured after the run).
- Relaunch (`POST /campaigns/:id/relaunch`) at 10M was never measured: it is a single
  synchronous HTTP transaction that deletes about 4.2 M matches, 8.4 M `match_items` and 2 M
  anomalies under the campaign lock.
- Export has no snapshot: the `409 campaign_running` refusal is only checked at the start of the
  download. A relaunch started during a download is not blocked; the pages read
  afterwards (pages of 5,000 matches, one query each) see the new state, and the file
  may then mix two states.
- Graceful shutdown: on SIGTERM, the worker takes no new job but lets the current job finish
  (handlers do not receive a stop signal): an import (~2 min at 10M) or a finalization
  (~85 s) exceeds the usual orchestrator delay (30 s before SIGKILL); the SIGKILL then forces
  a replay, which is safe (expired lease, idempotent job), but the work in progress is redone.
- API traces: no HTTP or pg traces (OpenTelemetry started with `instrumentations: []`,
  `packages/core/src/observability.ts`); only the worker's job executions have spans.
- Run history: `run_stats` is written at each finalization, but the API only exposes
  campaigns and their latest run (`latestRun`: id and status); neither `run_stats` nor the list of runs
  (no `GET /campaigns/:id/runs`).
