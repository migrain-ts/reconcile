# Benchmarks

Official benchmark of Reconcile (spec §5.7 and §8): local only, on the developer Mac, no paid cloud.
Every report states the hardware, the Postgres version and settings, and the Docker limits.

## Run

From a clean checkout (Node 22+, pnpm, Docker):

```sh
pnpm install
docker compose up -d postgres-bench      # Postgres 17, config/postgres-bench.conf, 127.0.0.1:55432
pnpm bench --size 100k                    # ~20 s in all (run ~7 s + dataset generation, accuracy, EXPLAIN)
pnpm bench --size 1m                      # ~1.5-2 min in all (run ~60 s + generation, accuracy, EXPLAIN)
pnpm bench --size 1m --assert-budgets     # exit 1 + a FAIL table if a budget of budgets.json is exceeded
docker compose stop postgres-bench
```

Options: `--size 100k|1m|10m` (TOTAL rows over both files, as in the accuracy/chaos tests),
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

The 10M line of a report is a LINEAR extrapolation, never a measurement.

## Caveats

- Figures hold for the stated machine only. Docker Desktop runs Postgres in a VM (6.28 GiB, 10 CPUs
  on the reference Mac) shared with any other running containers; the report lists the limits but
  cannot list the neighbours' load.
- Workers and Postgres share the same 10 cores; worker processes are single-threaded Node, so
  pass 3 (CPU-bound TypeScript scoring) scales with processes, not with `--concurrency`.
- Not measured: per-statement CPU inside Postgres, I/O wait, disk throughput of the Docker VM; the
  worker's Prometheus metrics (the harness reads logs and DB state instead).
- Sweep runs (`docs/benchmarks/sweep/`) are single executions: expect a few percent of noise.
- The sweep and native-Postgres reports (`sweep/`, `*-native-pg18.*`) were produced before the harness was committed: their git SHA is 68d8640 marked dirty (that SHA + the harness of 25ab026). The official 100k/1m reports record a clean e3b02ef.
- Budgets (`packages/bench/budgets.json`) cite, per value, the measured figure, the committed report(s) and the margin rule; `benchmark.test.ts` checks that they pass on the committed official reports.
