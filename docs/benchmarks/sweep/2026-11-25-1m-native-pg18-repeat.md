# Benchmark 1m — 2026-11-25T10:54:09.583Z

## Reproduce

| field | value |
|---|---|
| command | `pnpm bench --size 1m --database-url postgres://reconcile@127.0.0.1:55433/reconcile --tag native-pg18-repeat --out-dir docs/benchmarks/sweep` |
| git SHA | 68d864000e151739e92537f100086e52ffeabe2d (working tree dirty) |
| dataset | seed 1, 1 000 000 rows requested (total, both sides) |
| workers | 4 process(es) x concurrency 1 |
| worker env | WORKER_CONCURRENCY=1 WORKER_LEASE_SECONDS=60 WORKER_POLL_MS=500 WORKER_MAX_ATTEMPTS=3 IMPORT_BATCH_SIZE=20000 WORKER_METRICS_PORT=off LOG_LEVEL=info |
| database | postgres://reconcile@127.0.0.1:55433/reconcile (not docker (or unknown)) |
| node / pnpm | v26.5.0 / 10.14.0 |
| host load average (1 min) | 11.9 before, 11.0 after the run (other processes and containers share the machine) |

## Hardware

| field | value |
|---|---|
| CPU | Apple M1 Max, 10 cores |
| RAM | 32 GB |
| disk | Apple Fabric, SSD, 211 GiB free of 926 GiB |
| Postgres | 18.4 (Homebrew) |
| Docker limits | not in Docker |

Postgres settings (non-default ones and the key sizing ones; `[source]` when not default):

| setting | value |
|---|---|
| autovacuum | on |
| checkpoint_timeout | 15min [configuration file] |
| default_statistics_target | 100 |
| dynamic_shared_memory_type | posix [configuration file] |
| effective_cache_size | 3GB [configuration file] |
| effective_io_concurrency | 16 |
| fsync | on |
| full_page_writes | on |
| jit | on |
| listen_addresses | 127.0.0.1 [command line] |
| log_timezone | UTC [configuration file] |
| maintenance_work_mem | 512MB [configuration file] |
| max_connections | 100 [configuration file] |
| max_parallel_workers_per_gather | 2 |
| max_wal_size | 8GB [configuration file] |
| max_worker_processes | 8 |
| min_wal_size | 1GB [configuration file] |
| port | 55433 [command line] |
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
| total wall time (worker spawn -> run completed) | 53.4 s |
| import wall time (both files, concurrent jobs) | 12.6 s |
| import throughput overall | 79 624 rows/s |
| startRun (product ANALYZE + plan + enqueue) | 747 ms |
| run wall time (startRun -> completed) | 41.4 s |
| run status | completed (job failed lines 0, lease lost 0) |
| peak worker RSS (max over worker processes) | 220 MB |
| database size | 681.0 MB |
| autoPrecision / recall | 1.0000 / 0.9852 |

### Import

| side | rows | job wall time | rows/s |
|---|---|---|---|
| ledger | 516 636 | 11.8 s | 43 779 |
| bank | 483 364 | 11.8 s | 40 960 |

Per-side time = first harness poll seeing the import job running -> first poll seeing it done (250 ms resolution; includes worker start-up for the first jobs). Indexes of migrations 001-006 are present during the COPY (product path, R33).

### Passes

| pass | jobs | wall window | sum of job durations | median job | max job | rows resolved | matches | WAL |
|---|---|---|---|---|---|---|---|---|
| pass1 | 64 | 2.4 s | 8.9 s | 139 ms | 193 ms | 570 920 | 285 460 | 258.4 MB |
| pass2 | 26 | 1.9 s | 4.3 s | 179 ms | 210 ms | 120 496 | 60 248 | 58.6 MB |
| pass3 | 26 | 27.3 s | 104.3 s | 4.3 s | 4.7 s | 166 192 | 73 173 | 73.5 MB |
| finalize | 1 | 8.8 s | 8.8 s | 8.8 s | 8.8 s | 132 322 | not measured | 114.8 MB |

Job durations are the handlers' own `ms` (worker log lines `<kind> done`); window = first job start to last job end. Rows resolved = transactions in active `match_items` of the pass's matches (pass 1-3) or orphan anomalies inserted (finalize). WAL = `pg_current_wal_lsn` delta over the window (sampled every 250 ms; whole server).

Finalize steps (ms, from its log line): residue 1300, dupCopies 4326, duplicates 110, orphans 1419, currencyDiff 48, matchDiffs 1154, counts 140, analyze 183, totalMs 8848.

## Memory (peak RSS, sampled every 500 ms with `ps -o rss=`)

| process | pid | peak RSS | peak by job kind running |
|---|---|---|---|
| harness | 51211 | 148 MB | import 136, pass1 138, pass2 141, pass3 148, finalize 98 |
| worker 1 | 51318 | 171 MB | import 92, pass1 94, pass2 96, pass3 171, finalize 166 |
| worker 2 | 51319 | 220 MB | import 220, pass1 200, pass2 200, pass3 201, finalize 168 |
| worker 3 | 51320 | 168 MB | import 93, pass1 94, pass2 97, pass3 168, finalize 166 |
| worker 4 | 51321 | 187 MB | import 186, pass1 180, pass2 180, pass3 187, finalize 187 |

Postgres: peak not measured (not measured (not Docker)). 101 samples.

## Database size

Database 681.0 MB for 1 000 000 transactions: 714 B per transaction overall; `transactions` heap 201 B/row + its indexes 257 B/row.

| relation | kind | table | size |
|---|---|---|---|
| transactions | table | transactions | 191.4 MB |
| transactions_pass1_idx | index | transactions | 93.7 MB |
| transactions_pass2_idx | index | transactions | 73.2 MB |
| transactions_campaign_side_idx | index | transactions | 53.7 MB |
| match_items | table | match_items | 49.4 MB |
| matches | table | matches | 37.8 MB |
| anomalies | table | anomalies | 33.4 MB |
| transactions_pkey | index | transactions | 24.9 MB |
| match_items_active_tx_uq | index | match_items | 23.8 MB |
| matches_campaign_status_idx | index | matches | 18.4 MB |
| match_items_match_idx | index | match_items | 17.9 MB |
| anomalies_campaign_type_idx | index | anomalies | 14.6 MB |
| matches_campaign_id_idx | index | matches | 14.1 MB |
| matches_pkey | index | matches | 9.9 MB |
| anomalies_campaign_id_idx | index | anomalies | 6.2 MB |
| anomalies_pkey | index | anomalies | 4.4 MB |
| matches_job_idx | index | matches | 3.0 MB |
| anomalies_job_idx | index | anomalies | 1.3 MB |
| anomalies_campaign_status_idx | index | anomalies | 1.3 MB |
| jobs | table | jobs | 80.0 KB |

**Extrapolation (linear, not measured) to 10M transactions:** database ~6.7 GB, `transactions` + its indexes ~4.3 GB, total wall time ~8 min 54 s if everything stayed linear (it will not once the hot indexes stop fitting in RAM).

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
| months DISTINCT query at startRun (EXPLAIN ANALYZE after the run) | 169 ms |
| finalize orphans insert: FK trigger time (replay) | anomalies_campaign_id_fkey 288 ms / 132322 calls of 1340 ms |
| startRun call (product ANALYZE transactions + months + plan + enqueue) | 747 ms |
| ANALYZE transactions alone (re-run after the run, whole table) | 548 ms |
| finalize: job duration | 8848 ms |
| finalize: anomalies inserted in its transaction (excl. pass-3 ambiguous) | 202642 |
| finalize: WAL written during its window | 115 MB |
| pass 3: peak worker RSS while pass-3 jobs ran (vs 200 MB test bound) | 201 MB |
| import throughput with all indexes present (overall) | 79624 rows/s |
| duplicate anomalies vs truth duplicate copies | 10072 flagged / 10072 truth copies |
| orphan anomalies vs truth orphan rows | ledger 67840 / 54848, bank 64482 / 54862 (extras = rows the engine leaves unmatched by design: ambiguous units, missed fuzzyLabel) |

## Hot query plans (EXPLAIN (ANALYZE, BUFFERS), after the run, real parameters)

### startRun months DISTINCT — 169.1 ms

The months query of startRunIn (inside the run-start transaction).

```
Unique  (cost=34914.81..35124.43 rows=734 width=32) (actual time=166.358..169.034 rows=26.00 loops=1)
  Buffers: shared hit=24508
  ->  Gather Merge  (cost=34914.81..35120.02 rows=1762 width=32) (actual time=166.357..169.007 rows=78.00 loops=1)
        Workers Planned: 2
        Workers Launched: 2
        Buffers: shared hit=24508
        ->  Sort  (cost=33914.79..33916.62 rows=734 width=32) (actual time=164.216..164.217 rows=26.00 loops=3)
              Sort Key: (to_char(date_trunc('month'::text, (booked_on)::timestamp with time zone), 'YYYY-MM-DD'::text))
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=24508
              Worker 0:  Sort Method: quicksort  Memory: 25kB
              Worker 1:  Sort Method: quicksort  Memory: 25kB
              ->  HashAggregate  (cost=33867.00..33879.85 rows=734 width=32) (actual time=164.146..164.151 rows=26.00 loops=3)
                    Group Key: to_char(date_trunc('month'::text, (booked_on)::timestamp with time zone), 'YYYY-MM-DD'::text)
                    Batches: 1  Memory Usage: 49kB
                    Buffers: shared hit=24492
                    Worker 0:  Batches: 1  Memory Usage: 49kB
                    Worker 1:  Batches: 1  Memory Usage: 49kB
                    ->  Parallel Seq Scan on transactions  (cost=0.00..32825.34 rows=416667 width=32) (actual time=3.310..135.387 rows=333333.33 loops=3)
                          Filter: (campaign_id = '1'::bigint)
                          Buffers: shared hit=24492
Planning:
  Buffers: shared hit=3
Planning Time: 0.042 ms
Execution Time: 169.063 ms
```

### pass 1 bucket 13 (slowest pass-1 job, 193 ms in the run) — 154.1 ms

Replay of the job statement (PASS1_SQL) in a rolled-back transaction after deleting its own auto matches; rows matched by later passes stay excluded.

```
Insert on match_items  (cost=136577.24..136577.29 rows=0 width=0) (actual time=81.979..81.983 rows=0.00 loops=1)
  Buffers: shared hit=125872 dirtied=128 written=128
  CTE p
    ->  Subquery Scan on s  (cost=136577.21..136577.22 rows=1 width=24) (actual time=43.710..44.999 rows=4747.00 loops=1)
          Buffers: shared hit=59172
          ->  Sort  (cost=136577.21..136577.22 rows=1 width=16) (actual time=43.619..43.819 rows=4747.00 loops=1)
                Sort Key: t.id
                Sort Method: quicksort  Memory: 341kB
                Buffers: shared hit=54411
                ->  Merge Join  (cost=16.07..136577.20 rows=1 width=16) (actual time=0.144..43.023 rows=4747.00 loops=1)
                      Merge Cond: ((t.currency = t_1.currency) AND (t.amount_minor = t_1.amount_minor) AND (t.reference_norm = t_1.reference_norm) AND (t.booked_on = t_1.booked_on))
                      Join Filter: (((row_number() OVER w1) = (row_number() OVER w1)) AND (NOT (ANY ((t.id = (hashed SubPlan 1).col1) AND (t_1.id = (hashed SubPlan 1).col2)))))
                      Rows Removed by Join Filter: 165
                      Buffers: shared hit=54411
                            Buffers: shared hit=29478
                            ->  Index Only Scan using transactions_pass1_idx on transactions t  (cost=0.42..70868.31 rows=3671 width=33) (actual time=0.059..19.016 rows=5935.00 loops=1)
                                  Index Cond: ((campaign_id = '1'::bigint) AND (side = 'ledger'::text) AND (bucket = '13'::smallint))
                                  Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 2)))
                                  Rows Removed by Filter: 2671
                                  Heap Fetches: 8
                                  Buffers: shared hit=29478
                                  SubPlan 2
                                    ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.002..0.002 rows=0.25 loops=7940)
                                          Index Cond: (transaction_id = t.id)
                                          Heap Fetches: 5547
                                          Buffers: shared hit=29368
                            Buffers: shared hit=24930
                                  Buffers: shared hit=24930
                                  ->  Index Only Scan using transactions_pass1_idx on transactions t_1  (cost=0.42..65438.04 rows=3390 width=33) (actual time=0.043..16.261 rows=5677.00 loops=1)
                                        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (bucket = '13'::smallint))
                                        Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 3)))
                                        Rows Removed by Filter: 2329
                                        Heap Fetches: 11
                                        Buffers: shared hit=24930
                                        SubPlan 3
                                          ->  Index Only Scan using match_items_active_tx_uq on match_items mi_1  (cost=0.42..8.44 rows=1 width=4) (actual time=0.002..0.002 rows=0.15 loops=6691)
                                                Index Cond: (transaction_id = t_1.id)
                                                Heap Fetches: 4747
                                                Buffers: shared hit=24821
                      SubPlan 1
... (88 plan lines, trimmed)
```

### pass 2 month 2025-05-01 (slowest pass-2 job, 210 ms in the run) — 164.7 ms

Replay of PASS2_SQL as above.

```
Insert on match_items  (cost=547431.63..549203.93 rows=0 width=0) (actual time=129.032..129.036 rows=0.00 loops=1)
  Buffers: shared hit=194372 dirtied=65 written=65
  CTE p
    ->  Subquery Scan on s  (cost=544241.59..546634.09 rows=35446 width=24) (actual time=109.413..110.937 rows=2529.00 loops=1)
          Buffers: shared hit=159031
          ->  Subquery Scan on r  (cost=544241.59..546545.48 rows=35446 width=16) (actual time=109.401..110.410 rows=2529.00 loops=1)
                Filter: r.own
                Buffers: shared hit=156502
                ->  WindowAgg  (cost=544241.59..545836.57 rows=70891 width=33) (actual time=109.401..110.272 rows=2529.00 loops=1)
                      Window: w2 AS (PARTITION BY t.id)
                      Run Condition: (count(*) OVER w2 = 1)
                      Filter: ((count(*) OVER w1) = 1)
                      Buffers: shared hit=156502
                      ->  Sort  (cost=544241.52..544418.75 rows=70891 width=28) (actual time=109.397..109.486 rows=2529.00 loops=1)
                            Sort Key: t.id
                            Sort Method: quicksort  Memory: 215kB
                            Buffers: shared hit=156502
                                  Buffers: shared hit=156502
                                  ->  Sort  (cost=537289.48..537466.71 rows=70891 width=20) (actual time=108.478..108.543 rows=2529.00 loops=1)
                                        Sort Key: t_1.id
                                        Sort Method: quicksort  Memory: 195kB
                                        Buffers: shared hit=156502
                                        ->  Merge Join  (cost=464505.77..531578.04 rows=70891 width=20) (actual time=103.489..108.140 rows=2529.00 loops=1)
                                              Join Filter: ((NOT (ANY ((t.id = (hashed SubPlan 3).col1) AND (t_1.id = (hashed SubPlan 3).col2)))) AND (abs((t.booked_on - t_1.booked_on)) <= 3) AND (abs(((t.amount_minor)::numeric - (t_1.amount_minor)::numeric)) <= GREATEST('100'::numeric, (abs((t.amount_minor)::numeric) * '0'::numeric))))
                                              Buffers: shared hit=156502
                                              ->  Sort  (cost=206273.31..206299.96 rows=10661 width=33) (actual time=44.739..44.902 rows=5356.00 loops=1)
                                                    Sort Key: t_1.currency, t_1.reference_norm
                                                    Sort Method: quicksort  Memory: 485kB
                                                    Buffers: shared hit=64209
                                                    ->  Index Only Scan using transactions_pass2_idx on transactions t_1  (cost=0.42..205560.09 rows=10661 width=33) (actual time=0.064..31.452 rows=5356.00 loops=1)
                                                          Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (booked_on >= '2025-04-28'::date) AND (booked_on < '2025-06-04'::date))
                                                          Filter: ((reference_norm <> ''::text) AND (NOT EXISTS(SubPlan 2)))
                                                          Rows Removed by Filter: 19321
                                                          Heap Fetches: 17
                                                          Buffers: shared hit=64209
                                                          SubPlan 2
                                                            ->  Index Only Scan using match_items_active_tx_uq on match_items mi_1  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=0.74 loops=20390)
                                                                  Index Cond: (transaction_id = t_1.id)
                                                                  Heap Fetches: 2798
                                                                  Buffers: shared hit=63969
... (102 plan lines, trimmed)
```

### pass 3 ledger cursor, month 2024-07-01 (slowest pass-3 job, 4733 ms in the run) — 53.2 ms

LEDGER_CURSOR_SQL run to completion (the job FETCHes it 1000 rows at a time), after deleting the job's own matches.

```
Sort  (cost=216514.87..216542.60 rows=11093 width=110) (actual time=52.796..52.954 rows=7350.00 loops=1)
  Sort Key: t.currency, t.booked_on, t.id
  Sort Method: quicksort  Memory: 965kB
  Buffers: shared hit=91177
  ->  Index Scan using transactions_pass2_idx on transactions t  (cost=0.42..215769.57 rows=11093 width=110) (actual time=0.041..45.587 rows=7350.00 loops=1)
        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'ledger'::text) AND (booked_on >= '2024-07-01'::date) AND (booked_on < '2024-08-01'::date))
        Filter: (NOT EXISTS(SubPlan 1))
        Rows Removed by Filter: 14798
        Index Searches: 1
        Buffers: shared hit=91177
        SubPlan 1
          ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=0.67 loops=22148)
                Index Cond: (transaction_id = t.id)
                Heap Fetches: 4281
                Index Searches: 22148
                Buffers: shared hit=70726
Planning:
  Buffers: shared hit=34
Planning Time: 0.177 ms
Execution Time: 53.242 ms
```

### pass 3 bank window EUR 2024-07-08..2024-07-22 — 20.2 ms

BANK_WINDOW_SQL over one full 2w+1 = 15-day window (the job reads it incrementally, a day at a time after the first window).

```
Incremental Sort  (cost=145.85..106521.25 rows=4271 width=110) (actual time=1.783..20.086 rows=2284.00 loops=1)
  Sort Key: t.booked_on, t.id
  Presorted Key: t.booked_on
  Full-sort Groups: 15  Sort Method: quicksort  Average Memory: 31kB  Peak Memory: 31kB
  Pre-sorted Groups: 15  Sort Method: quicksort  Average Memory: 40kB  Peak Memory: 40kB
  Buffers: shared hit=35179
  ->  Index Scan using transactions_pass2_idx on transactions t  (cost=0.42..106398.88 rows=4271 width=110) (actual time=0.072..19.611 rows=2284.00 loops=1)
        Index Cond: ((campaign_id = '1'::bigint) AND (side = 'bank'::text) AND (booked_on >= '2024-07-08'::date) AND (booked_on <= '2024-07-22'::date))
        Filter: ((currency = 'EUR'::text) AND (NOT EXISTS(SubPlan 1)))
        Rows Removed by Filter: 7747
        Index Searches: 1
        Buffers: shared hit=35179
        SubPlan 1
          ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=0.71 loops=8010)
                Index Cond: (transaction_id = t.id)
                Heap Fetches: 1305
                Index Searches: 8010
                Buffers: shared hit=25336
Planning Time: 0.176 ms
Execution Time: 20.187 ms
```

### finalize residue — 1325.6 ms

RESIDUE_SQL (CREATE TEMP TABLE AS), planner guard on, as in the job.

```
Index Only Scan using transactions_pass2_idx on transactions t  (cost=0.42..8497585.11 rows=500000 width=39) (actual time=0.071..1292.946 rows=142392.00 loops=1)
  Index Cond: (campaign_id = '1'::bigint)
  Filter: (NOT EXISTS(SubPlan 1))
  Rows Removed by Filter: 857608
  Heap Fetches: 817
  Index Searches: 1
  Buffers: shared hit=3158654
  SubPlan 1
    ->  Index Only Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=4) (actual time=0.001..0.001 rows=0.86 loops=1000000)
          Index Cond: (transaction_id = t.id)
          Heap Fetches: 148640
          Index Searches: 1000000
          Buffers: shared hit=3148641
Planning Time: 0.065 ms
Execution Time: 1325.577 ms
```

### finalize duplicate copies — 3694.7 ms

DUPLICATES_TEMP_SQL.

```
Unique  (cost=513347.44..516485.21 rows=200 width=56) (actual time=3685.495..3686.413 rows=10072.00 loops=1)
  Buffers: shared hit=48984, temp read=19513 written=19518
  ->  Sort  (cost=513347.44..514916.33 rows=627555 width=56) (actual time=3685.495..3685.790 rows=10072.00 loops=1)
        Sort Key: c.id, c.orig, ('content'::text)
        Sort Method: quicksort  Memory: 857kB
        Buffers: shared hit=48984, temp read=19513 written=19518
        ->  Append  (cost=183985.06..431464.33 rows=627555 width=56) (actual time=1856.749..3684.220 rows=10072.00 loops=1)
              Buffers: shared hit=48984, temp read=19513 written=19518
              ->  Subquery Scan on c  (cost=183985.06..225911.71 rows=294222 width=56) (actual time=1856.748..2147.613 rows=10072.00 loops=1)
                    Filter: (c.orig < c.id)
                    Rows Removed by Filter: 870571
                    Buffers: shared hit=24492, temp read=11439 written=11442
                          Buffers: shared hit=24492, temp read=11439 written=11442
                          ->  Sort  (cost=183985.03..186191.70 rows=882667 width=126) (actual time=1620.715..1853.805 rows=880643.00 loops=1)
                                Sort Key: t.side, t.currency, t.amount_minor, t.booked_on, ((t.reference_norm)::text) COLLATE "C", ((t.counterparty_norm)::text) COLLATE "C", ((t.label_norm)::text) COLLATE "C"
                                Sort Method: external merge  Disk: 91512kB
                                Buffers: shared hit=24492, temp read=11439 written=11442
                                ->  Seq Scan on transactions t  (cost=0.00..39492.00 rows=882667 width=126) (actual time=0.005..128.981 rows=880643.00 loops=1)
                                      Rows Removed by Filter: 119357
                                      Buffers: shared hit=24492
              ->  Subquery Scan on d  (cost=167414.84..202414.84 rows=333333 width=56) (actual time=1536.182..1536.183 rows=0.00 loops=1)
                    Rows Removed by Filter: 1000000
                    Buffers: shared hit=24492, temp read=8074 written=8076
                          Buffers: shared hit=24492, temp read=8074 written=8076
                          ->  Sort  (cost=167414.84..169914.84 rows=1000000 width=46) (actual time=1098.400..1224.955 rows=1000000.00 loops=1)
                                Sort Key: t_1.side, ((t_1.dedup_key)::text) COLLATE "C"
                                Sort Method: external merge  Disk: 64592kB
                                Buffers: shared hit=24492, temp read=8074 written=8076
                                ->  Seq Scan on transactions t_1  (cost=0.00..36992.00 rows=1000000 width=46) (actual time=0.020..95.840 rows=1000000.00 loops=1)
                                      Buffers: shared hit=24492
  Buffers: shared hit=5
Planning Time: 0.179 ms
Execution Time: 3694.677 ms
... (43 plan lines, trimmed)
```

### finalize orphan detection + insert — 1340.2 ms

ORPHANS_SQL replayed after deleting the job's anomalies (FK trigger time is listed by EXPLAIN ANALYZE).

```
Insert on anomalies  (cost=18462.70..20778.30 rows=0 width=0) (actual time=1048.160..1048.162 rows=0.00 loops=1)
  Buffers: shared hit=1277571 dirtied=4376 written=4376, local hit=128 read=1344 written=277
  ->  Subquery Scan on "*SELECT*"  (cost=18462.70..20778.30 rows=132320 width=208) (actual time=73.465..123.704 rows=132322.00 loops=1)
        Buffers: shared hit=132337, local hit=128 read=1344 written=277
        ->  Sort  (cost=18462.70..18793.50 rows=132320 width=96) (actual time=73.410..84.636 rows=132322.00 loops=1)
              Sort Key: r.id
              Sort Method: quicksort  Memory: 15448kB
              Buffers: shared hit=2, local hit=128 read=1344 written=277
              ->  Hash Anti Join  (cost=365.00..7206.46 rows=132320 width=96) (actual time=0.900..50.352 rows=132322.00 loops=1)
                    Hash Cond: ((CASE r.side WHEN 'ledger'::text THEN 'orphan_ledger'::text ELSE 'orphan_bank'::text END = ra.type) AND (ARRAY[r.id] = ra.transaction_ids))
                    Buffers: shared hit=2, local hit=128 read=1344 written=277
                    ->  Hash Anti Join  (cost=354.62..4830.85 rows=132320 width=14) (actual time=0.863..22.398 rows=132322.00 loops=1)
                          Hash Cond: (r.id = d.id)
                          Buffers: local hit=128 read=1344 written=277
                          ->  Seq Scan on finalize_residue r  (cost=0.00..2767.92 rows=142392 width=14) (actual time=0.024..9.296 rows=142392.00 loops=1)
                                Buffers: local read=1344 written=277
                          ->  Hash  (cost=228.72..228.72 rows=10072 width=8) (actual time=0.836..0.837 rows=10072.00 loops=1)
                                Buckets: 16384  Batches: 1  Memory Usage: 522kB
                                Buffers: local hit=128
                                ->  Seq Scan on finalize_dup d  (cost=0.00..228.72 rows=10072 width=8) (actual time=0.002..0.416 rows=10072.00 loops=1)
                                      Buffers: local hit=128
                    ->  Hash  (cost=10.37..10.37 rows=1 width=43) (actual time=0.034..0.034 rows=0.00 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 8kB
                          Buffers: shared hit=2
                          ->  Index Scan using anomalies_campaign_status_idx on anomalies ra  (cost=0.29..10.37 rows=1 width=43) (actual time=0.034..0.034 rows=0.00 loops=1)
                                Index Cond: ((campaign_id = '1'::bigint) AND (status = ANY ('{accepted,dismissed}'::text[])))
                                Index Searches: 1
                                Buffers: shared hit=2
Planning:
  Buffers: shared hit=99
Planning Time: 0.331 ms
Trigger for constraint anomalies_campaign_id_fkey: time=288.193 calls=132322
Execution Time: 1340.246 ms
```

### API transactions page (unfiltered, first page of 100) — 0.9 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=45.88..1753.55 rows=101 width=156) (actual time=0.203..0.851 rows=101.00 loops=1)
  Buffers: shared hit=761
  ->  Result  (cost=45.88..3461.21 rows=202 width=156) (actual time=0.202..0.846 rows=101.00 loops=1)
        Buffers: shared hit=761
        ->  Sort  (cost=45.88..46.39 rows=202 width=155) (actual time=0.192..0.195 rows=101.00 loops=1)
              Sort Key: "*SELECT* 1".id
              Sort Method: quicksort  Memory: 60kB
              Buffers: shared hit=13
              ->  Result  (cost=0.42..38.15 rows=202 width=155) (actual time=0.024..0.156 rows=202.00 loops=1)
                    Buffers: shared hit=13
                    ->  Append  (cost=0.42..34.11 rows=202 width=103) (actual time=0.019..0.092 rows=202.00 loops=1)
                          Buffers: shared hit=13
                          ->  Subquery Scan on "*SELECT* 1"  (cost=0.42..16.20 rows=101 width=103) (actual time=0.019..0.044 rows=101.00 loops=1)
                                Buffers: shared hit=7
                                      Buffers: shared hit=7
                                      ->  Index Scan using transactions_campaign_side_idx on transactions t_1  (cost=0.42..76029.04 rows=519933 width=177) (actual time=0.019..0.034 rows=101.00 loops=1)
                                            Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'ledger'::text) AND (side <= 'ledger'::text))
                                            Buffers: shared hit=7
                          ->  Subquery Scan on "*SELECT* 2"  (cost=0.42..16.90 rows=101 width=103) (actual time=0.019..0.040 rows=101.00 loops=1)
                                Buffers: shared hit=6
                                      Buffers: shared hit=6
                                      ->  Index Scan using transactions_campaign_side_idx on transactions t_2  (cost=0.42..73486.49 rows=480067 width=177) (actual time=0.018..0.030 rows=101.00 loops=1)
                                            Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'bank'::text) AND (side <= 'bank'::text))
                                            Buffers: shared hit=6
        SubPlan 1
                Buffers: shared hit=748
                ->  Index Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=8) (actual time=0.002..0.002 rows=0.88 loops=101)
                      Index Cond: (transaction_id = "*SELECT* 1".id)
                      Buffers: shared hit=392
                ->  Index Scan using matches_pkey on matches m  (cost=0.42..8.44 rows=1 width=8) (actual time=0.005..0.005 rows=0.81 loops=89)
                      Index Cond: (id = mi.match_id)
                      Rows Removed by Filter: 0
                      Buffers: shared hit=356
  Buffers: shared hit=174
Planning Time: 0.437 ms
Execution Time: 0.877 ms
... (45 plan lines, trimmed)
```

### API transactions page (side=bank, matched=false) — 1.6 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=3447.51..3447.77 rows=101 width=156) (actual time=1.604..1.610 rows=101.00 loops=1)
  Buffers: shared hit=2603
  ->  Sort  (cost=3447.51..3447.77 rows=101 width=156) (actual time=1.604..1.606 rows=101.00 loops=1)
        Sort Key: t.id
        Sort Method: quicksort  Memory: 44kB
        Buffers: shared hit=2603
        ->  Subquery Scan on t  (cost=0.42..3444.15 rows=101 width=156) (actual time=0.016..1.587 rows=101.00 loops=1)
              Buffers: shared hit=2603
              ->  Limit  (cost=0.42..3442.13 rows=101 width=177) (actual time=0.014..1.550 rows=101.00 loops=1)
                    Buffers: shared hit=2603
                    ->  Index Scan using transactions_campaign_side_idx on transactions t_1  (cost=0.42..8179439.78 rows=240033 width=177) (actual time=0.014..1.546 rows=101.00 loops=1)
                          Index Cond: ((campaign_id = '1'::bigint) AND (side >= 'bank'::text) AND (side <= 'bank'::text))
                          Filter: (NOT EXISTS(SubPlan 1))
                          Rows Removed by Filter: 252
                          Index Searches: 1
                          Buffers: shared hit=2603
                          SubPlan 1
                            ->  Nested Loop  (cost=0.85..16.89 rows=1 width=4) (actual time=0.004..0.004 rows=0.71 loops=353)
                                  Buffers: shared hit=2589
                                  ->  Index Scan using match_items_active_tx_uq on match_items mi  (cost=0.42..8.44 rows=1 width=8) (actual time=0.001..0.001 rows=0.87 loops=353)
                                        Index Cond: (transaction_id = t_1.id)
                                        Index Searches: 353
                                        Buffers: shared hit=1365
                                  ->  Index Scan using matches_pkey on matches m  (cost=0.42..8.44 rows=1 width=8) (actual time=0.003..0.003 rows=0.82 loops=306)
                                        Index Cond: (id = mi.match_id)
                                        Filter: (status = ANY ('{auto,validated}'::text[]))
                                        Rows Removed by Filter: 0
                                        Index Searches: 306
                                        Buffers: shared hit=1224
Planning:
  Buffers: shared hit=138
Planning Time: 0.142 ms
Execution Time: 1.625 ms
```

### API matches page (first page of 100) — 1.4 ms

1 statement(s); time = sum of their execution times.

```
Nested Loop  (cost=25.87..2577.45 rows=101 width=80) (actual time=0.038..1.429 rows=101.00 loops=1)
  Buffers: shared hit=1318
  ->  Limit  (cost=0.42..4.58 rows=101 width=64) (actual time=0.005..0.028 rows=101.00 loops=1)
        Buffers: shared hit=5
        ->  Index Scan using matches_pkey on matches m  (cost=0.42..17530.14 rows=426073 width=64) (actual time=0.005..0.024 rows=101.00 loops=1)
              Filter: (campaign_id = '1'::bigint)
              Index Searches: 1
              Buffers: shared hit=5
  ->  Aggregate  (cost=25.44..25.45 rows=1 width=32) (actual time=0.014..0.014 rows=1.00 loops=101)
        Buffers: shared hit=1313
        ->  Sort  (cost=25.40..25.40 rows=2 width=42) (actual time=0.010..0.010 rows=2.00 loops=101)
              Sort Key: mi.side DESC, t.id
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=1313
              ->  Nested Loop  (cost=0.85..25.39 rows=2 width=42) (actual time=0.003..0.009 rows=2.00 loops=101)
                    Buffers: shared hit=1313
                    ->  Index Scan using match_items_match_idx on match_items mi  (cost=0.42..8.46 rows=2 width=15) (actual time=0.001..0.001 rows=2.00 loops=101)
                          Index Cond: (match_id = m.id)
                          Index Searches: 101
                          Buffers: shared hit=505
                    ->  Index Scan using transactions_pkey on transactions t  (cost=0.42..8.44 rows=1 width=245) (actual time=0.004..0.004 rows=1.00 loops=202)
                          Index Cond: (id = mi.transaction_id)
                          Index Searches: 202
                          Buffers: shared hit=808
Planning:
  Buffers: shared hit=32
Planning Time: 0.098 ms
Execution Time: 1.444 ms
```

### API matches page (status=proposed) — 1.8 ms

1 statement(s); time = sum of their execution times.

```
Nested Loop  (cost=25.87..2589.72 rows=101 width=80) (actual time=0.062..1.785 rows=101.00 loops=1)
  Buffers: shared hit=1342
  ->  Limit  (cost=0.42..16.84 rows=101 width=64) (actual time=0.013..0.040 rows=101.00 loops=1)
        Buffers: shared hit=6
        ->  Index Scan using matches_campaign_status_idx on matches m  (cost=0.42..12346.97 rows=75940 width=64) (actual time=0.013..0.035 rows=101.00 loops=1)
              Index Cond: ((campaign_id = '1'::bigint) AND (status = 'proposed'::text))
              Index Searches: 1
              Buffers: shared hit=6
  ->  Aggregate  (cost=25.44..25.45 rows=1 width=32) (actual time=0.017..0.017 rows=1.00 loops=101)
        Buffers: shared hit=1336
        ->  Sort  (cost=25.40..25.40 rows=2 width=42) (actual time=0.012..0.013 rows=2.31 loops=101)
              Sort Key: mi.side DESC, t.id
              Sort Method: quicksort  Memory: 25kB
              Buffers: shared hit=1336
              ->  Nested Loop  (cost=0.85..25.39 rows=2 width=42) (actual time=0.006..0.012 rows=2.31 loops=101)
                    Buffers: shared hit=1336
                    ->  Index Scan using match_items_match_idx on match_items mi  (cost=0.42..8.46 rows=2 width=15) (actual time=0.001..0.001 rows=2.31 loops=101)
                          Index Cond: (match_id = m.id)
                          Index Searches: 101
                          Buffers: shared hit=404
                    ->  Index Scan using transactions_pkey on transactions t  (cost=0.42..8.44 rows=1 width=245) (actual time=0.004..0.005 rows=1.00 loops=233)
                          Index Cond: (id = mi.transaction_id)
                          Index Searches: 233
                          Buffers: shared hit=932
Planning Time: 0.101 ms
Execution Time: 1.801 ms
```

### API anomalies page (type=orphan_bank) — 2.1 ms

1 statement(s); time = sum of their execution times.

```
Limit  (cost=0.42..18.34 rows=101 width=150) (actual time=2.060..2.125 rows=101.00 loops=1)
  Buffers: shared hit=1566
  ->  Index Scan using anomalies_pkey on anomalies  (cost=0.42..17349.45 rows=97794 width=150) (actual time=2.059..2.120 rows=101.00 loops=1)
        Filter: ((campaign_id = '1'::bigint) AND (type = 'orphan_bank'::text))
        Rows Removed by Filter: 13490
        Index Searches: 1
        Buffers: shared hit=1566
Planning:
  Buffers: shared hit=20
Planning Time: 0.077 ms
Execution Time: 2.131 ms
```

### API report (getReport) — 187.6 ms

4 statement(s); time = sum of their execution times.

```
Index Only Scan using campaigns_pkey on campaigns  (cost=0.15..8.17 rows=1 width=4) (actual time=0.032..0.032 rows=1.00 loops=1)
  Index Cond: (id = '1'::bigint)
  Heap Fetches: 1
  Index Searches: 1
  Buffers: shared hit=2
Planning Time: 0.031 ms
Execution Time: 0.037 ms
----
Finalize Aggregate  (cost=56545.99..56546.00 rows=1 width=24) (actual time=163.571..167.174 rows=1.00 loops=1)
  Buffers: shared hit=35827
  InitPlan 1
    ->  Finalize Aggregate  (cost=31742.22..31742.23 rows=1 width=8) (actual time=31.386..34.442 rows=1.00 loops=1)
          Buffers: shared hit=24492
                Buffers: shared hit=24492
                ->  Partial Aggregate  (cost=30742.00..30742.01 rows=1 width=8) (actual time=29.317..29.317 rows=1.00 loops=3)
                      Buffers: shared hit=24492
                      ->  Parallel Seq Scan on transactions  (cost=0.00..29700.33 rows=416667 width=0) (actual time=0.006..20.781 rows=333333.33 loops=3)
                            Buffers: shared hit=24492
        Buffers: shared hit=11335
        ->  Partial Aggregate  (cost=23803.54..23803.55 rows=1 width=16) (actual time=129.440..129.441 rows=1.00 loops=3)
              Buffers: shared hit=11335
              ->  Parallel Hash Join  (cost=9695.97..20701.84 rows=310170 width=5) (actual time=36.001..109.980 rows=285869.33 loops=3)
                    Buffers: shared hit=11335
                    ->  Parallel Seq Scan on match_items mi  (cost=0.00..10051.95 rows=363395 width=8) (actual time=0.047..21.102 rows=285869.33 loops=3)
                          Buffers: shared hit=6418
                          Buffers: shared hit=4917
                          ->  Parallel Seq Scan on matches m  (cost=0.00..7801.87 rows=151528 width=13) (actual time=0.010..15.250 rows=139627.00 loops=3)
                                Buffers: shared hit=4917
  Buffers: shared hit=139
Planning Time: 0.205 ms
Execution Time: 167.199 ms
  Buffers: shared hit=2
  ->  Sort  (cost=11.31..11.31 rows=1 width=16) (actual time=0.022..0.022 rows=1.00 loops=1)
        Sort Key: id DESC
        Sort Method: quicksort  Memory: 25kB
        Buffers: shared hit=2
        ->  Bitmap Heap Scan on campaign_runs  (cost=4.17..11.30 rows=1 width=16) (actual time=0.019..0.019 rows=1.00 loops=1)
              Buffers: shared hit=2
              ->  Bitmap Index Scan on campaign_runs_campaign_idx  (cost=0.00..4.17 rows=3 width=0) (actual time=0.002..0.002 rows=1.00 loops=1)
                    Index Cond: (campaign_id = '1'::bigint)
... (89 plan lines, trimmed)
```

## Budgets (`1m`)

No budget defined for this size class (packages/bench/budgets.json).
