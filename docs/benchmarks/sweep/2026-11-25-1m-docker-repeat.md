# Benchmark 1m — 2026-11-25T10:52:56.948Z

## Reproduce

| field | value |
|---|---|
| command | `pnpm bench --size 1m --tag docker-repeat --out-dir docs/benchmarks/sweep` |
| git SHA | 68d864000e151739e92537f100086e52ffeabe2d (working tree dirty) |
| dataset | seed 1, 1 000 000 rows requested (total, both sides) |
| workers | 4 process(es) x concurrency 1 |
| worker env | WORKER_CONCURRENCY=1 WORKER_LEASE_SECONDS=60 WORKER_POLL_MS=500 WORKER_MAX_ATTEMPTS=3 IMPORT_BATCH_SIZE=20000 WORKER_METRICS_PORT=off LOG_LEVEL=info |
| database | postgres://reconcile:***@127.0.0.1:55432/reconcile (docker container reconcile-postgres-bench) |
| node / pnpm | v26.5.0 / 10.14.0 |
| host load average (1 min) | 23.9 before, 13.4 after the run (other processes and containers share the machine) |

## Hardware

| field | value |
|---|---|
| CPU | Apple M1 Max, 10 cores |
| RAM | 32 GB |
| disk | Apple Fabric, SSD, 211 GiB free of 926 GiB |
| Postgres | 17.11 (Debian 17.11-1.pgdg13+2) |
| Docker limits | Docker Desktop 28.4.0 VM: 10 CPUs, 6.28 GiB; reconcile-postgres-bench: container memory limit none (VM bound), cpus none (VM bound), shm 1024 MiB |

Postgres settings (non-default ones and the key sizing ones; `[source]` when not default):

| setting | value |
|---|---|
| autovacuum | on |
| checkpoint_timeout | 15min [configuration file] |
| default_statistics_target | 100 |
| dynamic_shared_memory_type | posix [configuration file] |
| effective_cache_size | 3GB [configuration file] |
| effective_io_concurrency | 1 |
| fsync | on |
| full_page_writes | on |
| jit | on |
| listen_addresses | * [configuration file] |
| log_timezone | UTC [configuration file] |
| maintenance_work_mem | 512MB [configuration file] |
| max_connections | 100 [configuration file] |
| max_parallel_workers_per_gather | 2 |
| max_wal_size | 8GB [configuration file] |
| max_worker_processes | 8 |
| min_wal_size | 1GB [configuration file] |
| random_page_cost | 4 |
| shared_buffers | 1GB [configuration file] |
| synchronous_commit | on |
| wal_buffers | 16MB |
| work_mem | 32MB [configuration file] |

## Dataset

516 636 ledger + 483 364 bank rows (reused from `packages/bench/.bench-data/1m-seed1`). Rows per category: exact 550 776, amountDiff 59 914, dateShift 60 582, fuzzyLabel 138 890, oneToMany 39 853, ambiguous 10 059, duplicate 30 216, orphanLedger 54 848, orphanBank 54 862.

## Headline

| measure | value |
|---|---|
| total wall time (worker spawn -> run completed) | 55.6 s |
| import wall time (both files, concurrent jobs) | 13.9 s |
| import throughput overall | 72 067 rows/s |
| startRun (product ANALYZE + plan + enqueue) | 579 ms |
| run wall time (startRun -> completed) | 42.2 s |
| run status | completed (job failed lines 0, lease lost 0) |
| peak worker RSS (max over worker processes) | 222 MB |
| database size | 682.0 MB |
| autoPrecision / recall | 1.0000 / 0.9852 |

### Import

| side | rows | job wall time | rows/s |
|---|---|---|---|
| ledger | 516 636 | 12.9 s | 40 186 |
| bank | 483 364 | 12.9 s | 37 598 |

Per-side time = first harness poll seeing the import job running -> first poll seeing it done (250 ms resolution; includes worker start-up for the first jobs). Indexes of migrations 001-006 are present during the COPY (product path, R33).

### Passes

| pass | jobs | wall window | sum of job durations | median job | max job | rows resolved | matches | WAL |
|---|---|---|---|---|---|---|---|---|
| pass1 | 64 | 3.1 s | 11.6 s | 172 ms | 264 ms | 570 920 | 285 460 | 260.8 MB |
| pass2 | 26 | 2.0 s | 4.7 s | 192 ms | 230 ms | 120 496 | 60 248 | 52.8 MB |
| pass3 | 26 | 27.3 s | 103.4 s | 4.3 s | 4.6 s | 166 192 | 73 173 | 75.2 MB |
| finalize | 1 | 8.7 s | 8.7 s | 8.7 s | 8.7 s | 132 322 | not measured | 114.5 MB |

Job durations are the handlers' own `ms` (worker log lines `<kind> done`); window = first job start to last job end. Rows resolved = transactions in active `match_items` of the pass's matches (pass 1-3) or orphan anomalies inserted (finalize). WAL = `pg_current_wal_lsn` delta over the window (sampled every 250 ms; whole server).

Finalize steps (ms, from its log line): residue 1648, dupCopies 4005, duplicates 97, orphans 1146, currencyDiff 52, matchDiffs 1259, counts 185, analyze 169, totalMs 8689.

## Memory (peak RSS, sampled every 500 ms with `ps -o rss=`)

| process | pid | peak RSS | peak by job kind running |
|---|---|---|---|
| harness | 47060 | 142 MB | import 139, pass1 135, pass2 135, pass3 142, finalize 99 |
| worker 1 | 47259 | 215 MB | import 215, pass1 193, pass2 193, pass3 193, finalize 175 |
| worker 2 | 47260 | 179 MB | import 92, pass1 89, pass2 89, pass3 179, finalize 174 |
| worker 3 | 47261 | 222 MB | import 222, pass1 176, pass2 176, pass3 183, finalize 165 |
| worker 4 | 47262 | 206 MB | import 93, pass1 90, pass2 91, pass3 206, finalize 200 |

Postgres: peak 948 MB (docker stats MemUsage of reconcile-postgres-bench (container cgroup: backends + shared buffers + page cache charged to it)). 105 samples.

## Database size

Database 682.0 MB for 1 000 000 transactions: 715 B per transaction overall; `transactions` heap 201 B/row + its indexes 258 B/row.

| relation | kind | table | size |
|---|---|---|---|
| transactions | table | transactions | 191.4 MB |
| transactions_pass1_idx | index | transactions | 94.0 MB |
| transactions_pass2_idx | index | transactions | 73.2 MB |
| transactions_campaign_side_idx | index | transactions | 53.7 MB |
| match_items | table | match_items | 49.3 MB |
| matches | table | matches | 37.8 MB |
| anomalies | table | anomalies | 33.4 MB |
| transactions_pkey | index | transactions | 25.1 MB |
| match_items_active_tx_uq | index | match_items | 24.0 MB |
| matches_campaign_status_idx | index | matches | 18.6 MB |
| match_items_match_idx | index | match_items | 17.9 MB |
| anomalies_campaign_type_idx | index | anomalies | 14.6 MB |
| matches_campaign_id_idx | index | matches | 14.4 MB |
| matches_pkey | index | matches | 10.1 MB |
| anomalies_campaign_id_idx | index | anomalies | 6.2 MB |
| anomalies_pkey | index | anomalies | 4.4 MB |
| matches_job_idx | index | matches | 3.0 MB |
| anomalies_job_idx | index | anomalies | 1.3 MB |
| anomalies_campaign_status_idx | index | anomalies | 1.3 MB |
| jobs | table | jobs | 80.0 KB |

**Extrapolation (linear, not measured) to 10M transactions:** database ~6.7 GB, `transactions` + its indexes ~4.3 GB, total wall time ~9 min 16 s if everything stayed linear (it will not once the hot indexes stop fitting in RAM).

## Results

Matches by pass/status: pass1:auto 285 460, pass2:auto 60 248, pass3:proposed 73 173. Anomalies by type: ambiguous 3 354, amount_diff 29 957, date_gap 30 291, duplicate 10 072, orphan_bank 64 482, orphan_ledger 67 840.

## Accuracy (evaluateAccuracy vs truth.csv)

auto: 345708 matches, precision 1.0000, recall 0.8131 | proposed: 73173, precision 0.9999 | recall (any status) 0.9852 over 425149 matchable units
ambiguous units auto-matched 0, matched (any status) 0 | orphan units matched 5 | duplicate copy used for its original 0
| category | precision | recall | auto precision | auto recall | found | auto found | total | matches |
|---|---|---|---|---|---|---|---|---|
| exact | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 285460 | 285460 | 285460 | 285460 |
| amountDiff | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 29957 | 29957 | 29957 | 29957 |
| dateShift | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 30291 | 30291 | 30291 | 30291 |
| fuzzyLabel | 1.0000 | 0.9097 | 1.0000 | 0.0000 | 63177 | 0 | 69445 | 63178 |
| oneToMany | 0.9995 | 0.9994 | 1.0000 | 0.0000 | 9990 | 0 | 9996 | 9995 |
incorrect samples: proposed: L000019168|L000019169 , B000476449 [oneToMany orphanBank]; proposed: L000267382 , B000005428 [oneToMany orphanBank]; proposed: L000258442 , B000002342 [duplicate oneToMany]; proposed: L000216996 , B000388026 [oneToMany orphanBank]; proposed: L000372095 , B000181661 [duplicate orphanBank]; proposed: L000327163 , B000202163|B000148734 [oneToMany fuzzyLabel orphanBank]

## Deferred checks (ARCHITECTURE notes tagged Task 19)

| check | value |
|---|---|
| months DISTINCT query at startRun (EXPLAIN ANALYZE after the run) | 251 ms |
| finalize orphans insert: FK trigger time (replay) | anomalies_campaign_id_fkey 386 ms / 132322 calls of 1186 ms |
| startRun call (product ANALYZE transactions + months + plan + enqueue) | 579 ms |
| ANALYZE transactions alone (re-run after the run, whole table) | 282 ms |
| finalize: job duration | 8689 ms |
| finalize: anomalies inserted in its transaction (excl. pass-3 ambiguous) | 202642 |
| finalize: WAL written during its window | 115 MB |
| pass 3: peak worker RSS while pass-3 jobs ran (vs 200 MB test bound) | 206 MB |
| import throughput with all indexes present (overall) | 72067 rows/s |
| duplicate anomalies vs truth duplicate copies | 10072 flagged / 10072 truth copies |
| orphan anomalies vs truth orphan rows | ledger 67840 / 54848, bank 64482 / 54862 (extras = rows the engine leaves unmatched by design: ambiguous units, missed fuzzyLabel) |

## Hot query plans (EXPLAIN (ANALYZE, BUFFERS), after the run, real parameters)

### startRun months DISTINCT — 251.3 ms

The months query of startRunIn (inside the run-start transaction).

```
Unique  (cost=34911.74..35086.45 rows=733 width=32) (actual time=245.311..251.220 rows=26 loops=1)
  Buffers: shared hit=24505
  ->  Gather Merge  (cost=34911.74..35082.78 rows=1466 width=32) (actual time=245.309..251.209 rows=78 loops=1)
        Workers Planned: 2
        Workers Launched: 2
        Buffers: shared hit=24505
        ->  Sort  (cost=33911.71..33913.55 rows=733 width=32) (actual time=232.575..232.579 rows=26 loops=3)
              Sort Key: (to_char(date_trunc('month'::text, (booked_on)::timestamp with time zone), 'YYYY-MM-DD'::text))
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=24505
              Worker 0:  Sort Method: quicksort  Memory: 25kB
              Worker 1:  Sort Method: quicksort  Memory: 25kB
              ->  HashAggregate  (cost=33864.00..33876.83 rows=733 width=32) (actual time=232.527..232.534 rows=26 loops=3)
                    Group Key: to_char(date_trunc('month'::text, (booked_on)::timestamp with time zone), 'YYYY-MM-DD'::text)
                    Batches: 1  Memory Usage: 49kB
                    Buffers: shared hit=24489
                    Worker 0:  Batches: 1  Memory Usage: 49kB
                    Worker 1:  Batches: 1  Memory Usage: 49kB
                    ->  Parallel Seq Scan on transactions  (cost=0.00..32822.34 rows=416667 width=32) (actual time=0.078..192.265 rows=333333 loops=3)
                          Filter: (campaign_id = '1'::bigint)
                          Buffers: shared hit=24489
Planning:
  Buffers: shared hit=7
Planning Time: 0.088 ms
Execution Time: 251.283 ms
```

### pass 1 bucket 60 (slowest pass-1 job, 264 ms in the run) — 162.8 ms

Replay of the job statement (PASS1_SQL) in a rolled-back transaction after deleting its own auto matches; rows matched by later passes stay excluded.

```
Insert on match_items  (cost=68475.60..68475.65 rows=0 width=0) (actual time=93.236..93.242 rows=0 loops=1)
  Buffers: shared hit=115944 dirtied=112 written=112
  CTE p
    ->  Subquery Scan on s  (cost=68475.57..68475.58 rows=1 width=24) (actual time=50.409..52.187 rows=4413 loops=1)
          Buffers: shared hit=54072
          ->  Sort  (cost=68475.57..68475.58 rows=1 width=16) (actual time=50.276..50.641 rows=4413 loops=1)
                Sort Key: t.id
                Sort Method: quicksort  Memory: 330kB
                Buffers: shared hit=49647
                ->  Merge Join  (cost=14.33..68475.56 rows=1 width=16) (actual time=0.154..49.493 rows=4413 loops=1)
                      Merge Cond: ((t.currency = t_1.currency) AND (t.amount_minor = t_1.amount_minor) AND (t.reference_norm = t_1.reference_norm) AND (t.booked_on = t_1.booked_on))
                      Join Filter: (((row_number() OVER (?)) = (row_number() OVER (?))) AND (NOT (ANY ((t.id = (hashed SubPlan 1).col1) AND (t_1.id = (hashed SubPlan 1).col2)))))
                      Rows Removed by Join Filter: 164
                      Buffers: shared hit=49647
                            Buffers: shared hit=26689
                            ->  Index Only Scan using transactions_pass1_idx on transactions t  (cost=0.42..34938.10 rows=3407 width=33) (actual time=0.083..22.047 rows=5468 loops=1)
                                  Index Cond: ((campaign_id = '1'::bigint) AND (side = 'ledger'::text) AND (bucket = '60'::smallint))
                                  Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 2)))
                                  Rows Removed by Filter: 2464
                                  Heap Fetches: 0
                                  Buffers: shared hit=26689
                                  SubPlan 2
                                    ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..4.44 rows=1 width=4) (actual time=0.003..0.003 rows=0 loops=7391)
                                          Index Cond: (transaction_id = t.id)
                                          Heap Fetches: 4415
                                          Buffers: shared hit=26589
                            Buffers: shared hit=22955
                                  Buffers: shared hit=22955
                                  ->  Index Only Scan using transactions_pass1_idx on transactions t_1  (cost=0.42..33283.00 rows=3246 width=33) (actual time=0.034..18.755 rows=5216 loops=1)
                                        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (bucket = '60'::smallint))
                                        Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 3)))
                                        Rows Removed by Filter: 2188
                                        Heap Fetches: 0
                                        Buffers: shared hit=22955
                                        SubPlan 3
                                          ->  Index Only Scan using match_items_active_tx_uq on match_items mi_1  (cost=0.42..4.44 rows=1 width=4) (actual time=0.003..0.003 rows=0 loops=6151)
                                                Index Cond: (transaction_id = t_1.id)
                                                Heap Fetches: 4413
                                                Buffers: shared hit=22867
                      SubPlan 1
... (73 plan lines, trimmed)
```

### pass 2 month 2024-10-01 (slowest pass-2 job, 230 ms in the run) — 162.3 ms

Replay of PASS2_SQL as above.

```
Insert on match_items  (cost=537901.65..539662.50 rows=0 width=0) (actual time=123.105..123.114 rows=0 loops=1)
  Buffers: shared hit=187263 dirtied=60 written=60
  CTE p
    ->  Subquery Scan on s  (cost=534732.19..537109.27 rows=35217 width=24) (actual time=101.600..103.595 rows=2457 loops=1)
          Buffers: shared hit=153124
          ->  Subquery Scan on r  (cost=534732.19..537021.23 rows=35217 width=16) (actual time=101.583..102.893 rows=2457 loops=1)
                Filter: r.own
                Buffers: shared hit=150667
                ->  WindowAgg  (cost=534732.19..536316.89 rows=70434 width=33) (actual time=101.583..102.671 rows=2457 loops=1)
                      Filter: ((count(*) OVER (?)) = 1)
                      Run Condition: (count(*) OVER (?) = 1)
                      Buffers: shared hit=150667
                      ->  Sort  (cost=534732.12..534908.21 rows=70434 width=28) (actual time=101.578..101.737 rows=2457 loops=1)
                            Sort Key: t.id
                            Sort Method: quicksort  Memory: 212kB
                            Buffers: shared hit=150667
                                  Buffers: shared hit=150667
                                  ->  Sort  (cost=527828.19..528004.27 rows=70434 width=20) (actual time=99.862..100.114 rows=2457 loops=1)
                                        Sort Key: t_1.id
                                        Sort Method: quicksort  Memory: 192kB
                                        Buffers: shared hit=150667
                                        ->  Merge Join  (cost=455517.80..522156.85 rows=70434 width=20) (actual time=96.166..99.509 rows=2457 loops=1)
                                              Join Filter: ((NOT (ANY ((t.id = (hashed SubPlan 3).col1) AND (t_1.id = (hashed SubPlan 3).col2)))) AND (abs((t.booked_on - t_1.booked_on)) <= 3) AND (abs(((t.amount_minor)::numeric - (t_1.amount_minor)::numeric)) <= GREATEST('100'::numeric, (abs((t.amount_minor)::numeric) * '0'::numeric))))
                                              Buffers: shared hit=150667
                                              ->  Sort  (cost=204468.52..204494.89 rows=10550 width=33) (actual time=38.464..38.766 rows=5193 loops=1)
                                                    Sort Key: t_1.currency, t_1.reference_norm
                                                    Sort Method: quicksort  Memory: 476kB
                                                    Buffers: shared hit=63285
                                                    ->  Index Only Scan using transactions_pass2_idx on transactions t_1  (cost=0.42..203763.51 rows=10550 width=33) (actual time=0.071..31.148 rows=5193 loops=1)
                                                          Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (booked_on >= '2024-09-28'::date) AND (booked_on < '2024-11-04'::date))
                                                          Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 2)))
                                                          Rows Removed by Filter: 19045
                                                          Heap Fetches: 0
                                                          Buffers: shared hit=63285
                                                          SubPlan 2
                                                            ->  Index Only Scan using match_items_active_tx_uq on match_items mi_1  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=1 loops=20119)
                                                                  Index Cond: (transaction_id = t_1.id)
                                                                  Heap Fetches: 2702
                                                                  Buffers: shared hit=63060
                                              ->  Sort  (cost=251034.06..251066.44 rows=12951 width=33) (actual time=57.662..58.049 rows=6684 loops=1)
... (88 plan lines, trimmed)
```

### pass 3 ledger cursor, month 2024-12-01 (slowest pass-3 job, 4556 ms in the run) — 67.1 ms

LEDGER_CURSOR_SQL run to completion (the job FETCHes it 1000 rows at a time), after deleting the job's own matches.

```
Sort  (cost=215060.46..215088.00 rows=11015 width=110) (actual time=65.998..66.528 rows=7235 loops=1)
  Sort Key: t.currency, t.booked_on, t.id
  Sort Method: quicksort  Memory: 953kB
  Buffers: shared hit=90335
  ->  Index Scan using transactions_pass2_idx on transactions t  (cost=0.42..214320.96 rows=11015 width=110) (actual time=0.050..59.112 rows=7235 loops=1)
        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'ledger'::text) AND (booked_on >= '2024-12-01'::date) AND (booked_on < '2025-01-01'::date))
        Filter: (NOT EXISTS(SubPlan 1))
        Rows Removed by Filter: 14717
        Buffers: shared hit=90335
        SubPlan 1
          ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.002..0.002 rows=1 loops=21952)
                Index Cond: (transaction_id = t.id)
                Heap Fetches: 4124
                Buffers: shared hit=69981
Planning:
  Buffers: shared hit=34
Planning Time: 0.206 ms
Execution Time: 67.127 ms
```

### pass 3 bank window EUR 2024-12-08..2024-12-22 — 25.3 ms

BANK_WINDOW_SQL over one full 2w+1 = 15-day window (the job reads it incrementally, a day at a time after the first window).

```
Incremental Sort  (cost=139.02..101237.49 rows=4069 width=110) (actual time=2.050..25.171 rows=2339 loops=1)
  Sort Key: t.booked_on, t.id
  Presorted Key: t.booked_on
  Full-sort Groups: 15  Sort Method: quicksort  Average Memory: 31kB  Peak Memory: 31kB
  Pre-sorted Groups: 15  Sort Method: quicksort  Average Memory: 41kB  Peak Memory: 41kB
  Buffers: shared hit=34654
  ->  Index Scan using transactions_pass2_idx on transactions t  (cost=0.42..101121.60 rows=4069 width=110) (actual time=0.049..24.494 rows=2339 loops=1)
        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (booked_on >= '2024-12-08'::date) AND (booked_on <= '2024-12-22'::date))
        Filter: ((currency = 'EUR'::text) AND (NOT EXISTS(SubPlan 1)))
        Rows Removed by Filter: 7486
        Buffers: shared hit=34654
        SubPlan 1
          ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.002..0.002 rows=1 loops=7882)
                Index Cond: (transaction_id = t.id)
                Heap Fetches: 1349
                Buffers: shared hit=24996
Planning Time: 0.106 ms
Execution Time: 25.344 ms
```

### finalize residue — 1610.0 ms

RESIDUE_SQL (CREATE TEMP TABLE AS), planner guard on, as in the job.

```
Index Only Scan using transactions_pass2_idx on transactions t  (cost=0.42..8497531.93 rows=500000 width=39) (actual time=0.116..1567.553 rows=142392 loops=1)
  Index Cond: (campaign_id = '1'::bigint)
  Filter: (NOT EXISTS(SubPlan 1))
  Rows Removed by Filter: 857608
  Heap Fetches: 0
  Buffers: shared hit=3030906
  SubPlan 1
    ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=1 loops=1000000)
          Index Cond: (transaction_id = t.id)
          Heap Fetches: 21616
          Buffers: shared hit=3021617
Planning Time: 0.086 ms
Execution Time: 1609.975 ms
```

### finalize duplicate copies — 3875.6 ms

DUPLICATES_TEMP_SQL.

```
Unique  (cost=512915.56..516050.67 rows=200 width=56) (actual time=3857.933..3859.975 rows=10072 loops=1)
  Buffers: shared hit=48978, temp read=19513 written=19518
  ->  Sort  (cost=512915.56..514483.12 rows=627022 width=56) (actual time=3857.932..3858.672 rows=10072 loops=1)
        Sort Key: c.id, c.orig, ('content'::text)
        Sort Method: quicksort  Memory: 857kB
        Buffers: shared hit=48978, temp read=19513 written=19518
        ->  Append  (cost=183707.52..431105.12 rows=627022 width=56) (actual time=1842.123..3856.120 rows=10072 loops=1)
              Buffers: shared hit=48978, temp read=19513 written=19518
              ->  Subquery Scan on c  (cost=183707.52..225558.17 rows=293689 width=56) (actual time=1842.122..2220.662 rows=10072 loops=1)
                    Filter: (c.orig < c.id)
                    Rows Removed by Filter: 870571
                    Buffers: shared hit=24489, temp read=11439 written=11442
                    ->  WindowAgg  (cost=183707.52..214544.83 rows=881067 width=142) (actual time=1526.960..2167.846 rows=880643 loops=1)
                          Buffers: shared hit=24489, temp read=11439 written=11442
                          ->  Sort  (cost=183707.49..185910.15 rows=881067 width=126) (actual time=1526.945..1790.075 rows=880643 loops=1)
                                Sort Key: t.side, t.currency, t.amount_minor, t.booked_on, ((t.reference_norm)::text) COLLATE "C", ((t.counterparty_norm)::text) COLLATE "C", ((t.label_norm)::text) COLLATE "C"
                                Sort Method: external merge  Disk: 91512kB
                                Buffers: shared hit=24489, temp read=11439 written=11442
                                ->  Seq Scan on transactions t  (cost=0.00..39489.00 rows=881067 width=126) (actual time=0.007..124.737 rows=880643 loops=1)
                                      Filter: ((reference_norm <> ''::text) AND (campaign_id = '1'::bigint))
                                      Rows Removed by Filter: 119357
                                      Buffers: shared hit=24489
              ->  Subquery Scan on d  (cost=167411.84..202411.84 rows=333333 width=56) (actual time=1634.595..1634.597 rows=0 loops=1)
                    Filter: (d.orig < d.id)
                    Rows Removed by Filter: 1000000
                    Buffers: shared hit=24489, temp read=8074 written=8076
                    ->  WindowAgg  (cost=167411.84..189911.84 rows=1000000 width=62) (actual time=1090.590..1588.041 rows=1000000 loops=1)
                          Buffers: shared hit=24489, temp read=8074 written=8076
                          ->  Sort  (cost=167411.84..169911.84 rows=1000000 width=46) (actual time=1090.577..1236.732 rows=1000000 loops=1)
                                Sort Key: t_1.side, ((t_1.dedup_key)::text) COLLATE "C"
                                Sort Method: external merge  Disk: 64592kB
                                Buffers: shared hit=24489, temp read=8074 written=8076
                                ->  Seq Scan on transactions t_1  (cost=0.00..36989.00 rows=1000000 width=46) (actual time=0.024..111.865 rows=1000000 loops=1)
                                      Filter: ((dedup_key IS NOT NULL) AND (campaign_id = '1'::bigint))
                                      Buffers: shared hit=24489
Planning:
  Buffers: shared hit=5
Planning Time: 0.205 ms
Execution Time: 3875.607 ms
```

### finalize orphan detection + insert — 1186.0 ms

ORPHANS_SQL replayed after deleting the job's anomalies (FK trigger time is listed by EXPLAIN ANALYZE).

```
Insert on anomalies  (cost=18462.70..20778.30 rows=0 width=0) (actual time=794.028..794.039 rows=0 loops=1)
  Buffers: shared hit=1198290 dirtied=4436 written=4436, local hit=128 read=1344 written=277
  ->  Subquery Scan on "*SELECT*"  (cost=18462.70..20778.30 rows=132320 width=208) (actual time=104.070..158.819 rows=132322 loops=1)
        Buffers: shared hit=132335, local hit=128 read=1344 written=277
        ->  Sort  (cost=18462.70..18793.50 rows=132320 width=96) (actual time=103.989..113.446 rows=132322 loops=1)
              Sort Key: r.id
              Sort Method: quicksort  Memory: 15448kB
              Buffers: shared hit=2, local hit=128 read=1344 written=277
              ->  Hash Anti Join  (cost=365.00..7206.46 rows=132320 width=96) (actual time=1.767..75.011 rows=132322 loops=1)
                    Hash Cond: ((CASE r.side WHEN 'ledger'::text THEN 'orphan_ledger'::text ELSE 'orphan_bank'::text END = ra.type) AND (ARRAY[r.id] = ra.transaction_ids))
                    Buffers: shared hit=2, local hit=128 read=1344 written=277
                    ->  Hash Anti Join  (cost=354.62..4830.85 rows=132320 width=14) (actual time=1.739..41.251 rows=132322 loops=1)
                          Hash Cond: (r.id = d.id)
                          Buffers: local hit=128 read=1344 written=277
                          ->  Seq Scan on finalize_residue r  (cost=0.00..2767.92 rows=142392 width=14) (actual time=0.014..15.238 rows=142392 loops=1)
                                Buffers: local read=1344 written=277
                          ->  Hash  (cost=228.72..228.72 rows=10072 width=8) (actual time=1.719..1.720 rows=10072 loops=1)
                                Buckets: 16384  Batches: 1  Memory Usage: 522kB
                                Buffers: local hit=128
                                ->  Seq Scan on finalize_dup d  (cost=0.00..228.72 rows=10072 width=8) (actual time=0.003..0.889 rows=10072 loops=1)
                                      Buffers: local hit=128
                    ->  Hash  (cost=10.37..10.37 rows=1 width=43) (actual time=0.019..0.019 rows=0 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 8kB
                          Buffers: shared hit=2
                          ->  Index Scan using anomalies_campaign_status_idx on anomalies ra  (cost=0.29..10.37 rows=1 width=43) (actual time=0.018..0.019 rows=0 loops=1)
                                Index Cond: ((campaign_id = '1'::bigint) AND (status = ANY ('{accepted,dismissed}'::text[])))
                                Buffers: shared hit=2
Planning:
  Buffers: shared hit=93
Planning Time: 0.254 ms
Trigger for constraint anomalies_campaign_id_fkey: time=385.965 calls=132322
Execution Time: 1185.993 ms
```

### API transactions page (unfiltered, first page of 100) — 1.1 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=45.87..1753.53 rows=101 width=156) (actual time=0.321..1.036 rows=101 loops=1)
  Buffers: shared hit=761
  ->  Result  (cost=45.87..3461.19 rows=202 width=156) (actual time=0.320..1.026 rows=101 loops=1)
        Buffers: shared hit=761
        ->  Sort  (cost=45.87..46.37 rows=202 width=155) (actual time=0.310..0.320 rows=101 loops=1)
              Sort Key: "*SELECT* 1".id
              Sort Method: quicksort  Memory: 60kB
              Buffers: shared hit=13
              ->  Result  (cost=0.42..38.13 rows=202 width=155) (actual time=0.040..0.266 rows=202 loops=1)
                    Buffers: shared hit=13
                    ->  Append  (cost=0.42..34.09 rows=202 width=103) (actual time=0.033..0.170 rows=202 loops=1)
                          Buffers: shared hit=13
                          ->  Subquery Scan on "*SELECT* 1"  (cost=0.42..16.33 rows=101 width=103) (actual time=0.033..0.073 rows=101 loops=1)
                                Buffers: shared hit=7
                                      Buffers: shared hit=7
                                      ->  Index Scan using transactions_campaign_side_idx on transactions t_1  (cost=0.42..75526.43 rows=512100 width=177) (actual time=0.032..0.054 rows=101 loops=1)
                                            Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'ledger'::text) AND (side <= 'ledger'::text))
                                            Buffers: shared hit=7
                          ->  Subquery Scan on "*SELECT* 2"  (cost=0.42..16.75 rows=101 width=103) (actual time=0.045..0.082 rows=101 loops=1)
                                Buffers: shared hit=6
                                      Buffers: shared hit=6
                                      ->  Index Scan using transactions_campaign_side_idx on transactions t_2  (cost=0.42..73980.93 rows=487900 width=177) (actual time=0.045..0.065 rows=101 loops=1)
                                            Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'bank'::text) AND (side <= 'bank'::text))
                                            Buffers: shared hit=6
        SubPlan 1
                Buffers: shared hit=748
                ->  Index Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=8) (actual time=0.002..0.002 rows=1 loops=101)
                      Index Cond: (transaction_id = "*SELECT* 1".id)
                      Buffers: shared hit=392
                ->  Index Scan using matches_pkey on matches m  (cost=0.42..8.44 rows=1 width=8) (actual time=0.005..0.005 rows=1 loops=89)
                      Index Cond: (id = mi.match_id)
                      Rows Removed by Filter: 0
                      Buffers: shared hit=356
  Buffers: shared hit=171
Planning Time: 0.546 ms
Execution Time: 1.067 ms
... (41 plan lines, trimmed)
```

### API transactions page (side=bank, matched=false) — 2.4 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=3447.22..3447.47 rows=101 width=156) (actual time=2.383..2.397 rows=101 loops=1)
  Buffers: shared hit=2604
  ->  Sort  (cost=3447.22..3447.47 rows=101 width=156) (actual time=2.382..2.389 rows=101 loops=1)
        Sort Key: t.id
        Sort Method: quicksort  Memory: 44kB
        Buffers: shared hit=2604
        ->  Subquery Scan on t  (cost=0.42..3443.85 rows=101 width=156) (actual time=0.024..2.351 rows=101 loops=1)
              Buffers: shared hit=2604
              ->  Limit  (cost=0.42..3441.83 rows=101 width=177) (actual time=0.019..2.264 rows=101 loops=1)
                    Buffers: shared hit=2604
                    ->  Index Scan using transactions_campaign_side_idx on transactions t_1  (cost=0.42..8312194.70 rows=243950 width=177) (actual time=0.018..2.251 rows=101 loops=1)
                          Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'bank'::text) AND (side <= 'bank'::text))
                          Filter: (NOT EXISTS(SubPlan 1))
                          Rows Removed by Filter: 252
                          Buffers: shared hit=2604
                          SubPlan 1
                            ->  Nested Loop  (cost=0.85..16.89 rows=1 width=4) (actual time=0.006..0.006 rows=1 loops=353)
                                  Buffers: shared hit=2589
                                  ->  Index Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=8) (actual time=0.002..0.002 rows=1 loops=353)
                                        Index Cond: (transaction_id = t_1.id)
                                        Buffers: shared hit=1365
                                  ->  Index Scan using matches_pkey on matches m  (cost=0.42..8.44 rows=1 width=8) (actual time=0.004..0.004 rows=1 loops=306)
                                        Index Cond: (id = mi.match_id)
                                        Filter: (status = ANY ('{auto,validated}'::text[]))
                                        Rows Removed by Filter: 0
                                        Buffers: shared hit=1224
Planning:
  Buffers: shared hit=137
Planning Time: 0.282 ms
Execution Time: 2.432 ms
```

### API matches page (first page of 100) — 2.0 ms

1 statement(s); time = sum of their execution times.

```
Nested Loop  (cost=25.87..2577.48 rows=101 width=80) (actual time=0.070..1.937 rows=101 loops=1)
  Buffers: shared hit=1318
  ->  Limit  (cost=0.42..4.60 rows=101 width=64) (actual time=0.010..0.046 rows=101 loops=1)
        Buffers: shared hit=5
        ->  Index Scan using matches_pkey on matches m  (cost=0.42..17600.57 rows=425467 width=64) (actual time=0.009..0.036 rows=101 loops=1)
              Filter: (campaign_id = '1'::bigint)
              Buffers: shared hit=5
  ->  Aggregate  (cost=25.44..25.45 rows=1 width=32) (actual time=0.018..0.018 rows=1 loops=101)
        Buffers: shared hit=1313
        ->  Sort  (cost=25.40..25.40 rows=2 width=42) (actual time=0.013..0.013 rows=2 loops=101)
              Sort Key: mi.side DESC, t.id
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=1313
              ->  Nested Loop  (cost=0.85..25.39 rows=2 width=42) (actual time=0.004..0.011 rows=2 loops=101)
                    Buffers: shared hit=1313
                    ->  Index Scan using match_items_match_idx on match_items mi  (cost=0.42..8.46 rows=2 width=15) (actual time=0.001..0.001 rows=2 loops=101)
                          Index Cond: (match_id = m.id)
                          Buffers: shared hit=505
                    ->  Index Scan using transactions_pkey on transactions t  (cost=0.42..8.44 rows=1 width=245) (actual time=0.005..0.005 rows=1 loops=202)
                          Index Cond: (id = mi.transaction_id)
                          Buffers: shared hit=808
Planning:
  Buffers: shared hit=26
Planning Time: 0.162 ms
Execution Time: 1.962 ms
```

### API matches page (status=proposed) — 2.4 ms

1 statement(s); time = sum of their execution times.

```
Nested Loop  (cost=25.87..2590.01 rows=101 width=80) (actual time=0.103..2.399 rows=101 loops=1)
  Buffers: shared hit=1343
  ->  Limit  (cost=0.42..17.12 rows=101 width=64) (actual time=0.024..0.062 rows=101 loops=1)
        Buffers: shared hit=6
        ->  Index Scan using matches_campaign_status_idx on matches m  (cost=0.42..12268.41 rows=74187 width=64) (actual time=0.023..0.051 rows=101 loops=1)
              Index Cond: ((campaign_id = '1'::bigint) AND (status = 'proposed'::text))
              Buffers: shared hit=6
  ->  Aggregate  (cost=25.44..25.45 rows=1 width=32) (actual time=0.023..0.023 rows=1 loops=101)
        Buffers: shared hit=1337
        ->  Sort  (cost=25.40..25.40 rows=2 width=42) (actual time=0.017..0.017 rows=2 loops=101)
              Sort Key: mi.side DESC, t.id
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=1337
              ->  Nested Loop  (cost=0.85..25.39 rows=2 width=42) (actual time=0.008..0.015 rows=2 loops=101)
                    Buffers: shared hit=1337
                    ->  Index Scan using match_items_match_idx on match_items mi  (cost=0.42..8.46 rows=2 width=15) (actual time=0.001..0.001 rows=2 loops=101)
                          Index Cond: (match_id = m.id)
                          Buffers: shared hit=405
                    ->  Index Scan using transactions_pkey on transactions t  (cost=0.42..8.44 rows=1 width=245) (actual time=0.005..0.006 rows=1 loops=233)
                          Index Cond: (id = mi.transaction_id)
                          Buffers: shared hit=932
Planning Time: 0.161 ms
Execution Time: 2.427 ms
```

### API anomalies page (type=orphan_bank) — 2.2 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=0.42..18.63 rows=101 width=151) (actual time=2.123..2.200 rows=101 loops=1)
  Buffers: shared hit=1616
  ->  Index Scan using anomalies_pkey on anomalies  (cost=0.42..17278.26 rows=95830 width=151) (actual time=2.123..2.192 rows=101 loops=1)
        Filter: ((campaign_id = '1'::bigint) AND (type = 'orphan_bank'::text))
        Rows Removed by Filter: 13552
        Buffers: shared hit=1616
Planning:
  Buffers: shared hit=18
Planning Time: 0.078 ms
Execution Time: 2.209 ms
```

### API report (getReport) — 284.0 ms

4 statement(s); time = sum of their execution times.

```
Index Only Scan using campaigns_pkey on campaigns  (cost=0.15..8.17 rows=1 width=4) (actual time=0.021..0.022 rows=1 loops=1)
  Index Cond: (id = '1'::bigint)
  Heap Fetches: 1
  Buffers: shared hit=2
Planning Time: 0.045 ms
Execution Time: 0.032 ms
----
Finalize Aggregate  (cost=56523.32..56523.33 rows=1 width=24) (actual time=246.701..251.838 rows=1 loops=1)
  Buffers: shared hit=35942
  InitPlan 1
    ->  Finalize Aggregate  (cost=31739.22..31739.23 rows=1 width=8) (actual time=61.302..64.897 rows=1 loops=1)
          Buffers: shared hit=24489
                Buffers: shared hit=24489
                ->  Partial Aggregate  (cost=30739.00..30739.01 rows=1 width=8) (actual time=51.613..51.614 rows=1 loops=3)
                      Buffers: shared hit=24489
                      ->  Parallel Seq Scan on transactions  (cost=0.00..29697.33 rows=416667 width=0) (actual time=0.009..36.369 rows=333333 loops=3)
                            Buffers: shared hit=24489
        Buffers: shared hit=11453
        ->  Partial Aggregate  (cost=23783.87..23783.88 rows=1 width=16) (actual time=173.934..173.937 rows=1 loops=3)
              Buffers: shared hit=11453
              ->  Parallel Hash Join  (cost=9687.73..20676.92 rows=310695 width=5) (actual time=55.569..150.478 rows=285869 loops=3)
                    Buffers: shared hit=11453
                    ->  Parallel Seq Scan on match_items mi  (cost=0.00..10036.45 rows=362945 width=8) (actual time=0.036..23.624 rows=285869 loops=3)
                          Buffers: shared hit=6407
                          Buffers: shared hit=4910
                          ->  Parallel Seq Scan on matches m  (cost=0.00..7790.77 rows=151757 width=13) (actual time=0.013..20.816 rows=139627 loops=3)
                                Buffers: shared hit=4910
  Buffers: shared hit=137
Planning Time: 0.248 ms
Execution Time: 251.868 ms
  Buffers: shared hit=2
  ->  Sort  (cost=11.31..11.31 rows=1 width=16) (actual time=0.031..0.032 rows=1 loops=1)
        Sort Key: id DESC
        Sort Method: quicksort  Memory: 25kB
        Buffers: shared hit=2
        ->  Bitmap Heap Scan on campaign_runs  (cost=4.17..11.30 rows=1 width=16) (actual time=0.023..0.024 rows=1 loops=1)
              Buffers: shared hit=2
              ->  Bitmap Index Scan on campaign_runs_campaign_idx  (cost=0.00..4.17 rows=3 width=0) (actual time=0.005..0.005 rows=1 loops=1)
                    Index Cond: (campaign_id = '1'::bigint)
                    Buffers: shared hit=1
... (87 plan lines, trimmed)
```

## Budgets (`1m`)

No budget defined for this size class (packages/bench/budgets.json).
