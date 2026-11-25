# Benchmarks

Official benchmark of Reconcile (spec §5.7 and §8): local only, on the developer Mac, no paid cloud.
Every report states the hardware, the Postgres version and settings, and the Docker limits.

## Run

From a clean checkout (Node 22+, pnpm, Docker):

```sh
pnpm install
docker compose up -d postgres-bench      # Postgres 17, config/postgres-bench.conf, 127.0.0.1:55432
pnpm bench --size 100k                    # ~20 s in all (run ~6 s + dataset generation, accuracy, EXPLAIN)
pnpm bench --size 1m                      # ~1-1.5 min in all (run ~31 s + generation, accuracy, EXPLAIN)
pnpm bench --size 1m --assert-budgets     # exit 1 + a FAIL table if a budget of budgets.json is exceeded
pnpm bench --size 10m --assert-budgets    # ~10 min in all (run ~6.5 min + accuracy ~75 s + EXPLAIN ~2 min)
pnpm chaos-bench --size 10m --point pass3 --point pass1-post-commit   # ~30 min: reference + 2 kill -9 runs
docker compose stop postgres-bench
```

Options: `--size 100k|300k|1m|3m|5m|10m` (TOTAL rows over both files, as in the accuracy/chaos tests;
300k/3m/5m are scaling-sweep sizes without budgets),
`--per-side` (the size applies to EACH file: generator total = 2.1 x size so both files reach it),
`--workers N` (worker processes, default 4), `--concurrency M` (slots per process, default 1),
`--seed S` (default 1), `--database-url URL` (any server: the bench creates and drops its own
`bench_*` database there; needs CREATEDB), `--pg-container NAME|none` (container whose limits and
memory are reported; default `reconcile-postgres-bench` with the default URL, none otherwise),
`--keep-db`, `--out-dir DIR`, `--tag T` (file name suffix).

The dataset is generated once into `packages/bench/.bench-data/<size>-seed<S>` (git-ignored) and
reused. Each run gets a fresh, migrated database, so runs never see each other's rows.

## What a run does

The product path, unchanged (R33): register both files and enqueue their `import` jobs, spawn N
real worker processes (`node --import tsx apps/worker/src/main.ts`, product defaults: lease 60 s,
poll 500 ms, import batches of 20 000 rows, metrics endpoint off), `markImportsDone` + `startRun`
(with the product's own `ANALYZE transactions`), wait for the run to complete. All indexes of
migrations 001-006 exist during the COPY. No bench-only DROP INDEX, ANALYZE, VACUUM, unlogged
table, `fsync=off` or `synchronous_commit=off`: only the versioned, commented memory/checkpoint
sizing of `config/postgres-bench.conf`.

## Reports

`docs/benchmarks/<date>-<size>[-per-side][-<tag>].md` and the same data as `.json`, rewritten after
each stage (an interrupted run leaves a report marked PARTIAL). Sections:

| section | source |
|---|---|
| Reproduce | git SHA (+ dirty flag), command line, seed, worker env, node/pnpm versions |
| Hardware | `os.cpus()`, `os.totalmem()`, `diskutil info /` + `statfs`, `SHOW server_version`, `pg_settings` (non-default + key sizing), `docker info` / `docker inspect` |
| Import | per side: harness poll (250 ms) of the import job running -> done; rows from `transactions` |
| Passes | per job: the worker's own `<kind> done` log line (`ms`, end `time`); rows resolved from active `match_items`; WAL from `pg_current_wal_lsn` samples |
| Memory | `ps -o rss=` of every worker process and the harness every 500 ms, tagged with the job kinds running at that moment; Postgres = `docker stats` MemUsage of its container (includes page cache charged to the cgroup) |
| Database size | `pg_database_size`, `pg_table_size` / `pg_relation_size` per relation, bytes per transaction |
| Accuracy | `evaluateAccuracy` against `truth.csv` |
| Deferred checks | answers to the ARCHITECTURE notes tagged Task 19 |
| Hot query plans | `EXPLAIN (ANALYZE, BUFFERS)` after the run with the run's real parameters: pass jobs are REPLAYED in a rolled-back transaction (their own matches deleted first, as the job does); API read models through a proxy that explains every statement they issue |
| Budgets | `packages/bench/budgets.json` for that size class |

Below 10M rows, the "Extrapolation" line of a report is a LINEAR extrapolation to 10M, never a measurement (a 10M run prints none: it is measured).

`pnpm chaos-bench` (`src/chaos-bench.ts`, docs/ARCHITECTURE.md bench / chaos): reference run with the benchmark worker env, reduced to a sha256 digest of its sorted match and anomaly lines and dropped, then one run per kill point where a worker gets SIGKILL (`kill -9`) and a replacement resumes; report `docs/benchmarks/<date>-<size>-chaos.{md,json}` with every attempt.

## Scaling sweep after the pass-3 fix (Task 22b)

Reports `sweep/2026-11-25-{100k,300k,1m,3m,5m}-t22b.*` (sweep runs, not official reports; the 3m/5m ones sat in `docs/benchmarks/` until Task 23), all at git dcb10d0
(clean), 4 x 1 workers, Postgres 17.11 in Docker Desktop VM **13 GB** / 10 CPUs (the limit was
raised from 6.28 GiB during the task; `config/postgres-bench.conf` unchanged: shared_buffers 1GB).
Host load average 4-12 during the clean runs (other projects' containers running; it peaked at
~68 earlier in the day). The dataset spans 731 days whatever the size, so rows per day grow with it.

| size | total wall | import rows/s | pass 3 sum of jobs / wall | finalize | peak worker RSS (during pass 3) | DB size |
|---|---|---|---|---|---|---|
| 100k | 5.8 s | 56 370 | 4.7 s / 2.0 s | 0.73 s | 187 MB (187) | 80.5 MB |
| 300k | 10.8 s | 79 281 | 9.8 s / 3.2 s | 1.8 s | 213 MB (184) | 215 MB |
| 1M | 31.4 s | 81 024 | 24.3 s / 7.0 s | 7.1 s | 237 MB (205) | 690 MB |
| 3M | 96.1 s | 81 553 | 78.6 s / 20.5 s | 24.0 s | 251 MB (251) | 2.0 GB |
| 5M | 2 min 42 s | 79 158 | 154 s / 39.0 s | 35.6 s | 271 MB (271) | 3.3 GB |

Accuracy: autoPrecision 1.0000 at every size; recall 0.9840 at 100k, 0.9852 at 1M-5M. Identical to the pre-fix code where a pre-fix baseline exists (100k / 300k / 1M, same day at 200f903); 3M by content hash of the pass-3 results (docs/ARCHITECTURE.md, Task 22b).
Pass 3 before the fix (git 200f903, same day and host): sum of jobs 7.4 s / 19.9 s / 103.6 s at
100k / 300k / 1M, i.e. a growth exponent of 1.38 between 300k and 1M (x16 per x10 rows); after: 0.75
between 300k and 1M, 1.07 between 1M and 3M, 1.32 between 3M and 5M (the candidate pairs per
ledger still grow with density; only their costly scoring was cut). Details in docs/ARCHITECTURE.md
(bench / benchmark, Task 22b).

## Official reports, Task 23 (12.65 GiB VM)

All at a clean tree, 4 x 1 workers, Postgres 17.11 in Docker Desktop VM 12.65 GiB / 10 CPUs,
`config/postgres-bench.conf` unchanged, host load average 4-8 (other projects' containers running).

| report | git | total wall | import rows/s | pass 1 / 2 / 3 / finalize wall | worker peak RSS | Postgres peak | DB | autoPrecision / recall / autoRecall |
|---|---|---|---|---|---|---|---|---|
| `2026-11-25-100k-t23` | 50f14e7 | 5.7 s | 56 180 | 0.5 / 0.5 / 2.1 / 0.7 s | 174 MB | 0.8 GB | 81 MB | 1.0000 / 0.9840 / 0.8148 |
| `2026-11-25-1m-t23` | 50f14e7 | 30.6 s | 82 665 | 3.1 / 1.6 / 7.0 / 6.6 s | 216 MB | 0.9 GB | 692 MB | 1.0000 / 0.9852 / 0.8131 |
| `2026-11-25-10m-measure` (first 10M run, source of the 10M budgets) | 50f14e7 | 6 min 19 s | 75 673 | 32.6 / 21.1 / 115.3 / 77.4 s | 273 MB | 5.2 GB | 6.6 GB | 1.0000 / 0.9845 / 0.8121 |
| **`2026-11-25-10m`** (official, `--assert-budgets`: all ok) | f4277c2 | **6 min 27 s** | **77 592** | 34.9 / 21.9 / 115.1 / 84.7 s | **306 MB** | 5.1 GB | 6.6 GB | **1.0000 / 0.9845 / 0.8121** |
| `2026-11-25-10m-chaos` | f4277c2 | reference 383 s; kill -9 in pass 3 -> 448 s, after a pass-1 COMMIT -> 470 s | | | | | | `identical === true` both (digests of 4 185 325 match / 2 064 886 anomaly lines) |

f4277c2 = 50f14e7 + the 10M budgets (no engine or harness change). These are the only 10M runs of
Task 23 (plus the chaos reference, a third uninterrupted 10M run of 383 s). autoRecall is the
dataset's ceiling, not a loss: every exact/amountDiff/dateShift unit is auto-matched at every size
and fuzzyLabel/oneToMany are never auto by design (details in docs/ARCHITECTURE.md, Task 23).

Per-pass curves, sum of job durations (wall window), 4 workers; 300k/3M/5M from the Task 22b sweep:

| rows | pass 1 | pass 2 | pass 3 | finalize | total wall |
|---|---|---|---|---|---|
| 100k | 1.3 s (0.5) | 0.4 s (0.5) | 4.8 s (2.1) | 0.7 s | 5.7 s |
| 300k | 3.5 s (1.1) | 1.3 s (0.6) | 9.8 s (3.2) | 1.8 s | 10.8 s |
| 1M | 11.1 s (3.1) | 4.2 s (1.6) | 24.3 s (7.0) | 6.6 s | 30.6 s |
| 3M | 36.4 s (10.1) | 16.3 s (4.9) | 78.6 s (20.5) | 24.0 s | 96.1 s |
| 5M | 59.4 s (15.5) | 33.1 s (9.1) | 153.6 s (39.0) | 35.6 s | 2 min 42 s |
| 10M | 135.4 s (34.9) | 84.9 s (21.9) | 454.3 s (115.1) | 84.7 s | 6 min 27 s |

10M per side (`--per-side`, 21M rows, extensible objective, no budget): `2026-11-25-10m-per-side`
(76491e0) and `2026-11-25-10m-per-side-run2` (a5bfc15, adds the pass-3 anomaly causes): completed in
25 min 4 s / 21 min 43 s, import 64 072 / 63 534 rows/s, pass 3 wall 848 / 682 s, finalize 210 / 170 s,
worker peak RSS 344 / 336 MB, Postgres peak 5.7 / 5.6 GB, DB 14.0 GB. Identical results in both runs:
autoPrecision 1.0000, recall 0.9584, proposedPrecision 0.9788, and 365 621 `oversized_block` +
47 208 `oversized_group` anomalies (ledgers above `maxBlockSize` 2000 are left unmatched for review):
the 10M-per-side results differ in nature from 10M total (see docs/ARCHITECTURE.md, Task 23).

## Caveats

- Figures hold for the stated machine only. Docker Desktop runs Postgres in a VM shared with any other
  running containers (10 CPUs; 6.28 GiB for the Task 19 reports `2026-11-25-{100k,1m}.*` and the
  1M worker sweep, 12.65 GiB ("13 GB") from Task 22b on); each report records the limits it ran
  with but cannot list the neighbours' load (it records the host load average).
- Workers and Postgres share the same 10 cores; worker processes are single-threaded Node, so
  pass 3 (CPU-bound TypeScript scoring) scales with processes, not with `--concurrency`.
- Not measured: per-statement CPU inside Postgres, I/O wait, disk throughput of the Docker VM; the
  worker's Prometheus metrics (the harness reads logs and DB state instead).
- Sweep runs (`docs/benchmarks/sweep/`) are single executions: expect a few percent of noise.
- Worker RSS is the tight 10M budget: 306 MB of 360 MB (85%) in the official run, +12% between two identical runs (273 then 306 MB), +17.5% headroom left. Re-run an isolated RSS failure of a 10M `--assert-budgets` before reading it as a regression.
- Sizes and memory are base 1024 as produced by the harness (MB = MiB, GB = GiB).
- The Task 19 1M worker-sweep and native-Postgres reports (`sweep/2026-11-25-1m-{w*,docker-repeat,native-pg18-repeat}.*`, `*-native-pg18.*`) were produced before the harness was committed: their git SHA is 68d8640 marked dirty (that SHA + the harness of 25ab026). Every later report records a clean tree: the Task 19 official 100k/1m (e3b02ef), the Task 22b sweep (dcb10d0) and the Task 23 reports.
- Budgets (`packages/bench/budgets.json`) cite, per value, the measured figure, the committed report(s) and the margin rule; `benchmark.test.ts` checks that they pass on the committed official reports.
