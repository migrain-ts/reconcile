# Architecture de Reconcile

## packages/core

### core / normalisation (`src/normalize.ts`, `src/types.ts`)

All functions are pure and deterministic. Money is `bigint` minor units; no floats anywhere.

- `currencyExponent(code)`: ISO 4217 minor-unit exponent (JPY 0, EUR 2, BHD 3...). Unknown code throws.
- `parseAmount(input, opts, currency)`: string manipulation + `BigInt` only. Handles thousand separator, `-`/`+`, optional `(12.50)` negatives. Throws on garbage, on a minus sign combined with parentheses, or more decimals than the currency exponent (never rounds).
- `parseDate(input, format)`: returns `YYYY-MM-DD`; throws on nonexistent dates (2025-02-30), leap years respected.
- `normalizeText`: strip accents (NFD), lowercase, anything that is not a Unicode letter/digit collapses to one space (non-Latin scripts are kept), trimmed. `''` stays `''`.
- Accent folding applies only to combining marks U+0300-036F (Й/Ё fold to И/Е deliberately); other combining marks (kana voicing, Indic vowel signs, Thai/Arabic) are kept so distinct words never collide.
- `normalizeReference`: strip accents, uppercase, Unicode letters/digits only. `''` stays `''`.
- `bucketOf(currency, amountMinor, buckets)`: stable sha1-based hash, `0 <= b < buckets`; throws if `buckets` is not a positive integer.
- `computeDedupKey(tx)`: sha1 hex over the normalised fields (JSON-encoded, so field boundaries are unambiguous).

### core / rules & scoring (`src/rules.ts`, `src/score.ts`)

- `ruleSetSchema` (Zod) / `RuleSet` / `parseRuleSet(input)` (throws on invalid). Rejected: `dateWindowDays` (tolerance or fuzzy) not an int in 0..14, weights not summing to 1 within 1e-9, thresholds not ordered `0 <= proposeScore <= autoAcceptScore <= 1`, non-positive `amountScaleMinor`.
- `defaultRuleSet`:

| Key | Value |
|---|---|
| version / buckets | 1 / 64 |
| exact | `{ enabled: true }` |
| tolerance | `amountAbsMinor 100, amountPct 0, dateWindowDays 3` |
| fuzzy | `dateWindowDays 7, maxBlockSize 2000, maxGroupSize 5, amountScaleMinor 500` |
| fuzzy.weights | amount .35, date .15, reference .20, counterparty .15, label .15 |
| fuzzy thresholds | `autoAcceptScore .95, proposeScore .70, ambiguityDelta .05` |

- `similarity(a, b)`: mean of Dice on character trigrams and Dice on word-token sets, in [0,1], symmetric.
- `scoreCandidate(l, b, fuzzyCfg)`: weighted sum of components, divided by the weight total, capped at 1. Different currencies: score 0, all components 0. Amount = `max(0, 1 - |delta| / amountScaleMinor)` (bigint delta, converted to Number only for the ratio). Date = `max(0, 1 - |days| / dateWindowDays)`, days from the `YYYY-MM-DD` strings in UTC. Reference = 1 if equal and non-empty, else 0. Counterparty/label = `similarity`.
- Empty-string rule: an empty never equals an empty. `similarity('', '') === 0` and empty reference/counterparty/label components are 0 even if both sides are empty.

## packages/db

### db / schema (`migrations/001_init.sql`, `src/migrate.ts`, `src/pool.ts`)

- `runMigrations(pool)`: applies `migrations/NNN_*.sql` in name order, one transaction per file, recorded in `schema_migrations`; idempotent, serialized by an advisory lock. `createPool(url?)` defaults to `DATABASE_URL`.
- Tables: `source_profiles`, `rule_sets` (versioned definition jsonb), `campaigns`, `campaign_runs` (`rule_snapshot` jsonb), `imports` (`UNIQUE(campaign_id, side, sha256)`, `file_path`, `rows_committed`), `import_errors`, `transactions` (NormalizedTx columns + `campaign_id`, `import_id`, nullable `raw` jsonb that is NOT populated, for storage budget), `matches`, `match_items`, `anomalies` (types: orphan_ledger, orphan_bank, duplicate, amount_diff, currency_diff, date_gap, ambiguous; status open|accepted|dismissed; `note`, `resolved_at` since `004_anomaly_resolution.sql`), `jobs` (claim index on `(status, phase, id)`), `run_stats`.
- Integrity lock: `match_items` has a UNIQUE partial index on `(transaction_id) WHERE active`; a second active match on a transaction fails with `23505`.
- Indexes on `transactions`: the PK and, since `002_pass_indexes.sql`, `transactions_pass1_idx (campaign_id, side, bucket, currency, amount_minor, reference_norm, booked_on, id)`, which replaced `(campaign_id, side, bucket)` (same prefix), and since `003_pass2_indexes.sql` `transactions_pass2_idx (campaign_id, side, booked_on) INCLUDE (currency, reference_norm, amount_minor, id)`. Evidence in "pass 1 query plan" / "pass 2 query plan" below. `005_api_indexes.sql` adds the keyset-listing indexes `transactions (campaign_id, side, id)`, `(campaign_id, id)` on matches and anomalies, `matches (campaign_id, status, id)` and `anomalies (campaign_id, type, id)` (see apps/api); `006` adds `imports.original_name`.
- FK decision: FKs on cold/low-volume links (campaigns, runs, imports, import_errors, matches, match_items.match_id). No FK on `transactions.campaign_id`/`import_id` nor `match_items.transaction_id` (hot, COPY/bulk insert speed at 10M rows); integrity there is enforced by the application and the partial unique index.
- Relations deliberately WITHOUT a foreign key: `transactions.campaign_id`, `transactions.import_id`, `match_items.transaction_id`, `matches.job_id`, `anomalies.run_id`, `anomalies.job_id`, `jobs.run_id`, `jobs.campaign_id`, `run_stats.run_id`. Where FKs exist the action is the default NO ACTION (deleting a campaign with dependents is blocked by design), except `match_items.match_id` (ON DELETE CASCADE).
- Packages are consumed as TS source (package `exports` point to `src/*.ts`, no build step): runtime consumers need a TS runner (tsx).
- Type convention: money is `bigint` minor units. `pg` returns int8 as a string and we keep that default (no global type parser): ids are strings, amounts are converted with `BigInt(str)`.

### db / test harness (`src/testing.ts`, `src/globalSetup.ts`)

- `withTestDb(fn)` (import from `@reconcile/db/testing`): creates a fresh database on a shared Postgres 17 testcontainer, runs migrations, calls `fn(pool)`, drops the database (the pool has a no-op `error` listener: the forced DROP may kill a connection still closing). The container is started once per vitest run by `@reconcile/db/globalSetup` (env `RECONCILE_TEST_PG_URL`); without that globalSetup it is started lazily once per process. Other packages can add `globalSetup: ['@reconcile/db/globalSetup']` to share one container.

### db / jobs queue (`src/jobs.ts`)

Postgres-backed queue on the `jobs` table. API: `enqueue` (one INSERT, Pool or PoolClient), `claimNext`, `heartbeat`, `complete`, `fail`.

- State machine: `queued -> running -> done`; `running -> queued` on `fail` (attempts < maxAttempts) or `-> failed` (attempts >= maxAttempts); a `running` job whose lease expired is either re-claimed (`running -> running`, attempts + 1) or, if attempts >= maxAttempts, set `failed` ('lease expired after max attempts') by `claimNext` before it selects.
- Claim: single `UPDATE ... WHERE id = (SELECT ... ORDER BY phase, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING`; candidates are `queued` or `running` with `lease_until < now()`. Sets worker_id, lease_until, heartbeat_at, attempts + 1.
- Phase barrier: a job with a `run_id` is claimable only if no job of the same run with a lower phase is `queued` or `running` (`done`/`failed` are terminal and lift it). Jobs with `run_id` null (imports) have no barrier. A running job with an expired lease still blocks until it is reclaimed or failed.
- Lease/heartbeat: the worker owns the job while `worker_id` matches, status is `running` and the lease is unexpired. `heartbeat` returns false otherwise (lost lease); `complete`/`fail` are no-ops unless worker_id matches and status is `running`.
- `workerId` must be unique per concurrent execution slot (e.g. `<pid>-<slot>`): ownership is checked by worker_id only. `complete`/`fail` still succeed after lease expiry as long as nobody reclaimed the job (at-least-once semantics). The claim itself also enforces `attempts < maxAttempts` on expired leases, so attempts never exceed the bound.

### db / campaigns, runs & planner (`src/campaigns.ts`, `src/planner.ts`)

- `createCampaign` validates with `parseRuleSet` and stores the rule set in `rule_sets` (unique name `campaign-<uuid>`), linked by `campaigns.rule_set_id`; status `draft`.
- Campaign state machine (`transitionCampaign`, pure; anything else throws `InvalidTransitionError`):

```
draft --imports_done--> ready --run_started--> running --run_completed--> completed
ready --imports_done--> ready (idempotent)     running --run_partial-->   partial
completed|partial|failed --relaunch--> ready   running --run_failed-->    failed
```
  `markImportsDone` applies `imports_done` when every import is `done` and at least one ledger and one bank import exist.
- `startRun` (one transaction): `SELECT ... FOR UPDATE` on the campaign, reject with `RunAlreadyActiveError` if status is `running` or a run is queued/running (concurrent calls: exactly one wins), require `ready`, insert `campaign_runs` (`running`, `rule_snapshot` = rule set at that moment), query distinct months of the campaign's transactions (both sides), `planJobs` + `enqueue`, set campaign `running`, commit. Run and jobs appear atomically or not at all.
- `planJobs(runId, campaignId, rules, months)` is pure. Phases (a phase without jobs is simply absent; numbers are fixed so the barrier holds):

| Phase | Jobs | Params |
|---|---|---|
| 1 | `pass1` per bucket (skipped if `exact.enabled === false`) | `{bucket}` |
| 2 / 3 | `pass2` even / odd parity months | `{month}` |
| 4 / 5 | `pass3` even / odd parity months | `{month}` |
| 6 | `finalize` | `{}` |

- Month parity = `(year*12 + month) % 2`: adjacent calendar months always differ (also Dec to Jan), so months of one phase are at least one full month apart and the +-14-day read margins (max `dateWindowDays`) of two jobs in the same phase never overlap.
- `refreshRunStatus`: returns `'running'` and mutates nothing while any job of the run is queued/running. Once all jobs are terminal: `failed` if every job failed, `partial` if any failed, else `completed`. One transaction, lock order campaign row then run row (same as `startRun`), job counts read under the locks. Campaign transitions only if the run is the campaign's latest (max id) and the campaign is still `running`; a run already final just returns its stored status (idempotent, safe under concurrent calls, a late refresh of an old run never touches a newer run's campaign).
- Rule sets are per-campaign `rule_sets` rows edited in place (no versioning); runs are protected by their `rule_snapshot`.
- `markImportsDone` / `startRun` throw `CampaignNotFoundError` for an unknown campaign.
- `startRunIn(client, campaignId)` is `startRun`'s body on the caller's transaction (`startRun = inTx(startRunIn)`); used by `relaunchCampaign`. `inTx` is exported for `review.ts`.

### db / reports (`src/reports.ts`)

Definitions (R22): a transaction is **matched** if it is in an active `match_items` row of an `auto` or `validated` match; **proposed** if in an active item of a `proposed` match (awaiting review: not an orphan, but unmatched for the rate); `imported` = transactions of the campaign (both sides); `unmatched = imported - matched`; `matchRate = matched / imported`, `0` when `imported = 0` (never NaN/Infinity, also for empty or single-side campaigns).
- `campaignCounts(db, campaignId) -> { imported, matched, proposed }`: one query (count of transactions + `matches` join active `match_items` with status filters). Shared by finalize (run_stats) and `getReport`.
- `getReport(pool, campaignId) -> { imported, matched, unmatched, proposed, anomalies, matchRate, durationMs }`: live counts (`campaignCounts`); `anomalies: Record<AnomalyType, number>` with every type present (0 when absent), counted by `anomalies.run_id` of the **latest finished run** (highest id with status `completed` or `partial`; all anomaly statuses counted) **plus resolved (`accepted|dismissed`) anomalies of any run** (R27: kept across relaunches and never re-created (R26), so counted exactly once); `durationMs` = that run's `finished_at - started_at`, `null` when the campaign has no finished run (then all anomaly counts are 0). A queued/running or `failed` run is ignored. Unknown campaign -> `CampaignNotFoundError`. `AnomalyType` / `ANOMALY_TYPES` live in `@reconcile/core` (`types.ts`).

### db / review & relaunch (`src/review.ts`, `migrations/004_anomaly_resolution.sql`)

Each action is one transaction that row-locks its target (`SELECT ... FOR UPDATE`), so concurrent calls serialize. Unknown id -> `NotFoundError` (`entity`, `id`); forbidden transition -> `ReviewStateError` (`code`).

```
match:   auto|proposed --validateMatch--> validated      (validated: validate is a no-op)
         auto|proposed|validated --rejectMatch--> rejected (rejected: reject is a no-op; validate -> MATCH_REJECTED)
anomaly: open --resolveAnomaly--> accepted|dismissed      (same resolution again: no-op; other one -> ANOMALY_ALREADY_RESOLVED)
```
- `rejectMatch` sets the match's `match_items.active = false` (transactions free again) but keeps the items: they define the rejected pairs (R25). Concurrent validate + reject end `rejected` either way (validate-then-reject is allowed; reject-then-validate throws `ReviewStateError`).
- `resolveAnomaly(pool, id, 'accepted'|'dismissed', note?)` writes `status`, `note`, `resolved_at` (columns added by 004); any anomaly type, `ambiguous` included.
- `relaunchCampaign(pool, campaignId) -> { runId }`, ONE transaction: lock the campaign; `RunAlreadyActiveError` if it is `running` or has a queued/running run; `transitionCampaign(status, 'relaunch')` (only `completed|partial|failed`, else `InvalidTransitionError`); on the latest run: delete `auto|proposed` matches (items cascade) and `open` anomalies; keep `validated` matches (their active items exclude their transactions from the new run through the passes' existing active anti-joins), `rejected` matches (R25) and resolved anomalies (R26); then `startRunIn` (startRun's body on the same client) -> new run and jobs. A crash leaves the old state intact.
- **R25, rejected pairs are sticky**: a (ledger L, bank B) pair a human rejected is never proposed or matched again by any run or job. Rejected pairs = every ledger x bank pair of the items of each `rejected` match of the campaign (`REJECTED_PAIRS_SQL`, `apps/worker/src/passes/sql.ts`; a rejected group rejects each of its pairs). Pass 1 drops a rejected ordinal pair after pairing (both rows stay for later passes); pass 2 excludes it from the candidates (it is no competitor either, so another unique pair may now match); both via `notRejectedPair` = uncorrelated `(l.id, b.id) NOT IN (rejected pairs)`, planned as a hashed SubPlan (read once, one hash probe per candidate, whatever the stats; an anti join on it was planned as a nested loop, candidates x rejected). Pass 3 loads the set once per job: a rejected pair is never scored (core or competitor) and, for exact-sum groups, members rejected with the target are dropped from the target's pool before `searchGroups` (a group's ledger-bank pairs are exactly (target, member) pairs, so this excludes exactly the groups holding a rejected pair). Evidence (200k rows, 100 rejected matches, bucket 3 / month 2024-06, median of 5 EXPLAIN ANALYZE): same plan shapes (merge joins, index-only scans on transactions, `match_items_active_tx_uq` probes) plus one hashed SubPlan in the join filter; pass 1 18.1 -> 18.4 ms, pass 2 83.5 -> 92.8 ms.
- **R26, resolved anomalies are not re-created**: finalize (orphan_ledger/orphan_bank, duplicate, currency_diff, amount_diff, date_gap) and pass 3 (`ambiguous`) insert an anomaly only if the campaign has no `accepted|dismissed` anomaly with the same `type` and equal `transaction_ids` (`notResolvedAnomaly`, sql.ts). Key comparison: `bigint[] =`, i.e. same ids in the same order; every producer emits a deterministic order (single id; `[ledger, bank]` for currency_diff; ids sorted for amount_diff/date_gap and ambiguous). `details` is not compared. Known limitation (accepted): the R26 key is `(type, transaction_ids)`, so a pass-3 `ambiguous` anomaly with reason `oversized_block` and one with reason `oversized_group` on the same single ledger collide (both `ambiguous`, `{ledger}`); resolving one suppresses the other.
- **R27, resolved anomalies survive a job replay**: finalize and pass 3 delete only their own `open` anomalies on replay (`job_id = this job AND status = 'open'`; finalize still never touches `ambiguous`). A human-resolved anomaly of the same run keeps its row, status and note, and R26 prevents an open twin from being inserted. `getReport` counts resolved anomalies of any run (see db / reports).

## packages/ingest

Turns a source file into `NormalizedTx` using a **source profile** (zod `sourceProfileSchema`, type `SourceProfile`): `format` (csv|json|ndjson), `csv {delimiter, hasHeader, encoding utf-8|latin1}`, `columns` (name map; `amount` and `bookedOn` required; `externalId`, `currency`, `reference`, `counterparty`, `label` optional), `defaultCurrency`, `dateFormat`, `decimalSeparator`, `thousandSeparator`, `signConvention` (`as-is`|`invert`). Presets in `presets.ts`: `csvFr`, `csvUs`, `ndjson`.

`parseRecords(input: Readable, profile)` is an async generator (never buffers the file) yielding `{ rowNumber, record }` or `{ rowNumber, error }`. Record values are always strings. `rowNumber` is the 1-based record number (CSV header, empty CSV lines and blank NDJSON lines excluded).
- CSV: `csv-parse` (BOM stripped, CRLF, quoted newlines, custom delimiter, latin1). Without header, columns are addressed by 0-based index string (`"2"`). A malformed row (e.g. wrong column count) yields an error entry and parsing continues. Unrecoverable errors (unterminated quote, input stream error) make the iterator throw after previously parsed rows were yielded.
- JSON array: `stream-json` `streamArray`; NDJSON: line splitting, a bad line yields an error entry. JSON numbers are stringified; nested objects are flattened to dotted keys (`meta.ref`), so a column can be mapped as `"meta.ref"`. A non-object element yields an error entry; invalid JSON in an array is unrecoverable (throws).

Error entries are `{ rowNumber, error, raw? }`: `raw` is the original CSV record / NDJSON line (truncated to 2000 chars, for `import_errors`); JSON-array element errors have none. CSV column-count checking is done in `parseCsv` (csv-parse runs with `relax_column_count` + `raw`), so bad rows stream with backpressure and nothing is buffered on the side (an all-bad file stays flat). The source `input` stream is destroyed on completion, early exit (`break`/`return`) and error. A profile with `format: 'csv'` and no `csv` block defaults to `{ delimiter: ',', hasHeader: true, encoding: 'utf-8' }` via the schema transform.

`normalizeRow(record, profile, side, buckets = 64)` never throws; error messages name the mapped column (`missing amount (column "montant")`) and wrap parse failures (`invalid amount "<v>": <reason>`, `invalid date "<v>": <reason>`); returns `{ ok: true, tx }` or `{ ok: false, error }` (missing/invalid amount, date or currency; currency = mapped column, else `defaultCurrency`, else `missing currency`). It applies `parseAmount` (+ sign inversion), `parseDate`, `normalizeText`/`normalizeReference`, `bucketOf` and `computeDedupKey` from `@reconcile/core`.

### Import pipeline (`importFile.ts`)

`importFile(pool, { importId, filePath, profile, batchSize, onBatchCommitted? })` loads `campaign_id` and `side` from the `imports` row (the caller never supplies the side), returns a no-op `{0,0,0}` if `status='done'`, otherwise sets `status='running'` and streams `parseRecords` -> `normalizeRow` and writes by batches of `batchSize` file records (good + error rows). Returns `{ inserted, errors, skippedAlreadyCommitted }` (what this call wrote / skipped). The handler, not `importFile`, sets `done`/`failed`.
- **Batch = one DB transaction**: (a) `COPY transactions (...) FROM STDIN` through `pg-copy-streams` (rows already normalised in TS, no staging table, `raw` left NULL), (b) insert the batch's `import_errors` (`line_no` = record number, `message`, `raw` = original line or JSON of the record, clipped to 2000 chars), (c) `UPDATE imports SET rows_committed = <last record number of the batch>`, (d) commit. Data and checkpoint are atomic, so a crash leaves either the whole batch or nothing. Each batch transaction first runs `SELECT rows_committed ... FOR UPDATE` and compares it to the value this run expects (initial value, then its own last commit); a mismatch means another run of the same import advanced it (e.g. a lost lease re-claimed the job), so the batch rolls back and `ConcurrentImportError` is thrown. A failed batch releases its pooled client with the error when the failure was not a clean rollback, so a broken connection is discarded.
- **Resume**: `rows_committed = N` means records 1..N are durably done. A re-run re-parses the file and skips records with `rowNumber <= N` (counted in `skippedAlreadyCommitted`), then continues; the final table equals an uninterrupted run (no duplicates, no gaps). On resume (`rows_committed > 0`) the file's sha256 is recomputed by streaming and compared with `imports.sha256`; a mismatch throws `ImportFileChangedError` (the handler marks the import `failed`). An unrecoverable parse error propagates and loses only the uncommitted batch. `onBatchCommitted(n)` is a test hook (crash simulation).
- **COPY escaping**: text format, tab-separated; `\`, tab, LF, CR are backslash-escaped, NULL is `\N`, NUL characters are dropped (Postgres cannot store them). Amounts are the decimal text of the bigint. Memory stays bounded by one batch (500k-line file: RSS delta ~64 MB at batchSize 20 000).
- **Duplicate detection**: `registerImport(pool, { campaignId, side, filePath, sourceProfileId })` streams the file for its sha256 and inserts the `imports` row; the `UNIQUE (campaign_id, side, sha256)` violation (SQLSTATE 23505) becomes `DuplicateImportError`. The same file on the other side is accepted.
- **Worker handler** (`apps/worker/src/handlers/import.ts`, kind `import`, params `{ importId }`): joins `imports` and `source_profiles` (the whole profile JSON lives in `source_profiles.mapping`, parsed with `sourceProfileSchema`), runs `importFile` with `IMPORT_BATCH_SIZE` (default 20000), returns early if the import is already `done`, otherwise runs and sets `imports.status='done'`, or `'failed'` (best effort, never masking the original error) and rethrows so the queue records the error; a missing import row just throws. A queue retry after a crash is the resume path.

## packages/bench

Synthetic dataset generator with ground truth (`generateDataset(cfg, outDir)`, `src/generate.ts`; `src/truth.ts` holds the category list and truth line format). CLI: `pnpm --filter @reconcile/bench gen --size 100k --seed 1 --out <dir>` (sizes `100k`, `1m`, `10m` = total rows over both files, `10m-per-side` = 21M rows in total so that both files have at least 10M rows with the default mix, approximately: ledger ~10.8M, bank ~10.2M; other labels are rejected; `--seed` must be an integer in 0..4294967295; default out `./.bench-data/<size>` is relative to the cwd, i.e. `packages/bench/.bench-data` under `pnpm --filter`, and git-ignored).

Output: `ledger.csv`, `bank.csv` (the ingest `csvFr` profile, importable unmodified: header from `presets.csvFr.columns`, `;`, decimal comma, space thousands, `DD.MM.YYYY`; ids `L<9 digits>` / `B<9 digits>`, unique per side) and `truth.csv` with columns `ledger_ids,bank_ids,category` (ids pipe-joined, empty when none).

`GenConfig { seed, total, mix, currencies? }`: `total` = rows over both files, `mix` fractions are row fractions (must sum to 1 +/- 1e-9, else the call throws). A unit of work (1..5 rows) is drawn per category with probability fraction / mean rows per unit; `counts[category]` is the rows actually produced by units of that category (a `duplicate` unit's 3 rows count as `duplicate`). When fewer rows remain than a unit may produce, 1-row orphan units complete the total exactly. `defaultMix`: exact .55, amountDiff .06, dateShift .06, fuzzyLabel .14, oneToMany .04, ambiguous .01, duplicate .03, orphanLedger .055, orphanBank .055 (45% non-exact). Currencies: EUR ~80%, USD, GBP, CHF, JPY (exponent 0, integer amounts); amounts log-normal 1..500 000 major units, ~5% negative; dates uniform over 2024-01..2025-12 (shifted ones may spill a few days outside).

| category | rows | construction | expected outcome |
|---|---|---|---|
| `exact` | 1L+1B | same non-empty unique reference, amount, currency, date, counterparty, label | pass 1 |
| `amountDiff` | 1L+1B | same reference/currency/date; bank amount = ledger +/- 1..100 minor units (never 0) | pass 2 (tolerance 100) |
| `dateShift` | 1L+1B | same reference/amount/currency; bank date shifted 1..3 days | pass 2 (window 3) |
| `fuzzyLabel` | 1L+1B | bank reference empty, ledger reference set; same amount/currency; date +/- 0..2 d; bank label noisy (typos, truncation, case, accent, `CARTE dd/mm ` prefix, word swap), counterparty sometimes lowercased/truncated | pass 3 (vocabulary of 3000 names, 2500 words keeps candidates rarely ambiguous) |
| `oneToMany` | 2..4L+1B | bank amount = sum of the ledger lines; same counterparty and date; no references | pass 3 grouping |
| `ambiguous` | 2L+1B | two ledger lines identical except id (no reference), one bank line matching both equally; truth: both ledger ids, the bank id | must NOT be auto-accepted |
| `duplicate` | 2L+1B | an `exact` pair plus a byte-identical copy of the ledger line (new id); truth: the pair as `exact`, and `<dup id>,,duplicate` | pair pass 1, copy stays unmatched |
| `orphanLedger` / `orphanBank` | 1 | unique reference, no counterpart | unmatched |

Every ledger/bank id appears in exactly one truth row.

Determinism: only seeded `mulberry32` generators (units, bank routing, bank shuffle); no clock or `Math.random`; same seed gives byte-identical files. `Math.exp/log/cos` are deterministic within a Node major version only, and seeds are truncated to u32.

References: `R<9 digits>` come from a seeded 30-bit Feistel bijection of the unit counter (cycle-walked below 1e9), so they are unique but uncorrelated with file order (no sequential refs that would make index/join benchmarks cache-friendly).

Streaming and ordering: lines are accumulated into 128K-char chunks written to `fs` write streams, awaiting `drain` on backpressure. The ledger file is written in unit order (refs and dates are random per unit, so there is no key correlation). The bank file is globally shuffled in flat memory: each bank line is routed to one of K temp part files (`outDir/.tmp-parts`, K = ceil(estimated bank bytes / 16 MB), 1..200) by the seeded PRNG, then each part is read back, Fisher-Yates shuffled and appended to `bank.csv`; the temp dir is removed in a `finally`. An `error` on any write stream destroys the others and rejects `generateDataset`. Truth rows are written in unit order. Throughput is in the report (hundreds of thousands of rows/s).

Notes for the evaluator (Task 18):
- `duplicate`: the ledger original `l` and its copy `d` are interchangeable. Pairing `d` with the bank row is equally correct, so score `{l,d}` as one equivalence class (match to either, the other left unmatched). Pass 1 may also see two same-reference ledger candidates as ambiguous and match neither; do not assume pass 1 resolves it.
- `ambiguous` is only evaluable as "the bank id must NOT be auto-accepted against either ledger id".
- `fuzzyLabel` noise is a mild perturbation of the ledger label; real bank labels diverge more, so recall on `fuzzyLabel` may differ from production.

## apps/api

Fastify 5 HTTP API. `buildServer(deps: { pool, uploadDir, maxUploadBytes?, progressPollMs?, progressPingMs? }, opts?: { logger, corsOrigin })` (`src/server.ts`) registers the route plugins of `src/routes/*.ts`. Routes are thin: the read-model SQL (`matchesPage`, `transactionsPage` + `MATCHED_SQL`, `anomaliesPage`, `runProgress`) lives in `packages/db/src/readmodels.ts`, the import retry/delete in `packages/db/src/imports.ts`, the import row insert in `registerImportRow` (ingest, shared with `registerImport`). Every route has zod schemas (`fastify-type-provider-zod` 7, zod 4) for params, query, body and response; the OpenAPI document is generated from them (`@fastify/swagger`), UI at `/docs`, JSON at `/docs/json`. The API never imports worker code: it only enqueues jobs (R12: `@reconcile/worker` is a devDependency, used by the tests to run the jobs inline).

Conventions: int8 ids and amounts are JSON **strings** (R6); path ids and cursors must match `^\d+$` within the bigint range, else 400. Lists use keyset pagination: `?cursor=<last id>&limit=` (default 100, 1..500, more -> 400), response `{ items, nextCursor }` (`nextCursor` null on the last page; the query reads `limit + 1` rows to know). JSON bodies are capped at 1 MiB.

| Route | Notes |
|---|---|
| `GET/POST /profiles` | body `{ name, profile }`, `profile` = ingest `sourceProfileSchema`, stored whole in `source_profiles.mapping`; duplicate name -> 409 |
| `GET/POST /campaigns`, `GET /campaigns/:id` | POST body `{ name, ruleSet? }` (`ruleSetSchema`, default rules otherwise) -> `createCampaign`; GET one adds `ruleSet` and `latestRun` |
| `POST /campaigns/:id/imports?side=ledger\|bank&profileId=` | multipart, one file part (see Uploads); 201 import |
| `GET /campaigns/:id/imports` | status, `rowsCommitted`, `sha256`, `originalName` (never the server path) |
| `POST /imports/:id/retry` | failed import only: back to `pending` + a new `import` job (`retryImport`); 202 import |
| `DELETE /imports/:id` | failed import only: deletes it, its transactions and errors, then its file (`deleteImport`); 204 |
| `POST /campaigns/:id/runs` | `markImportsDone` (draft -> ready), then in one transaction: lock the campaign, 409 `imports_pending` if any import is not `done`, `startRunIn`; 201 `{ runId }` |
| `POST /campaigns/:id/relaunch` | `relaunchCampaign`; 201 `{ runId }` |
| `GET /runs/:id/progress` | SSE (below) |
| `GET /campaigns/:id/matches?status=` | matches with their items (`transactionId, side, active, externalId, amountMinor, currency, bookedOn`; inactive items of rejected matches included) |
| `POST /matches/:id/validate\|reject` | `validateMatch` / `rejectMatch`; 200 `{ id, status }` |
| `GET /campaigns/:id/anomalies?type=` | `transactionIds` as strings, `details`, `note`, `resolvedAt` |
| `POST /anomalies/:id/resolve` | body `{ resolution: accepted\|dismissed, note? }` -> `resolveAnomaly` |
| `GET /campaigns/:id/transactions?side=&matched=true\|false` | normalised fields + `matched` (R22: active item of an `auto`/`validated` match; `proposed` counts as unmatched) |
| `GET /campaigns/:id/report` | `getReport` (`proposed` included; empty campaign -> `matchRate: 0`) |
| `GET /campaigns/:id/export?format=csv\|json` | streamed (below) |

Errors (one `setErrorHandler`, body `{ error, message, ... }`): zod validation -> 400 `bad_request` (with `issues`); unknown campaign/run/match/anomaly (`NotFoundError`, `CampaignNotFoundError`) -> 404 `not_found`; `ReviewStateError` -> 409 `{ error: 'conflict', code: MATCH_REJECTED | ANOMALY_ALREADY_RESOLVED }`; `RunAlreadyActiveError` -> 409 `RUN_ALREADY_ACTIVE`; `InvalidTransitionError` (e.g. run of a draft campaign missing a side, relaunch of a draft) -> 409 `INVALID_TRANSITION`; `ImportStateError` -> 409 `{ error: 'conflict' | 'file_missing', code: IMPORT_NOT_FAILED | CAMPAIGN_RUNNING | IMPORT_MATCHED | FILE_MISSING }`; duplicate upload -> 409 `duplicate_import` with the existing `importId`; export of a running campaign -> 409 `campaign_running`; unknown route -> 404 `not_found` (`setNotFoundHandler`, same shape); other Fastify/plugin client errors keep their 4xx (413 `payload_too_large` for uploads); anything else -> 500 `{ error: 'internal_error', message: 'internal server error' }`, the error itself only logged. No stack or SQL ever reaches a response.

Uploads (`routes/imports.ts`): campaign must exist (404) and be `draft` or `ready` (409; a running or finished campaign takes no new file, relaunch reuses its rows), `profileId` must exist (400). The file part is streamed (`@fastify/multipart`, `pipeline`) through a sha256 hashing Transform into `uploadDir/<random UUID>.upload` (created with flag `wx`): never buffered, never named after the client. The client file name (already reduced to a base name by the multipart parser) is stored only as `imports.original_name` (migration `006`). Size limit `maxUploadBytes` (env `UPLOAD_MAX_BYTES`, default 10 GiB): a truncated file -> 413 and the partial file is deleted. Then one transaction locks the campaign (serializes with `POST /runs`), inserts `imports` (`registerImportRow`) and enqueues the `import` job (`{ importId }`, phase 0, no run) that the worker's import handler processes. The `UNIQUE (campaign_id, side, sha256)` violation -> the stored file is deleted and 409. Any failure after the file was written deletes it.

Failed imports (R28): a `failed` import blocks `POST /runs` (409 `imports_pending`, like `markImportsDone`). Two ways out, both only for a `failed` import of a campaign that is not `running` (else 409), each locking the campaign then the import (same order as the upload and `startRun`): `POST /imports/:id/retry` checks that the stored file still exists (409 `file_missing` otherwise), sets `pending` and enqueues a new `import` job; the handler resumes after `rows_committed` and `importFile` re-checks the file's sha256 (`ImportFileChangedError` -> failed again). `DELETE /imports/:id` deletes, in ONE transaction, the import's transactions (`campaign_id, side, import_id`: read through the `(campaign_id, side, id)` range, since `transactions.import_id` has no index), its `import_errors` and the `imports` row, then removes the file after the commit (best effort, a failure is logged). This frees `(campaign, side, sha256)` so a corrected or identical file can be uploaded again. Defensive check: 409 `IMPORT_MATCHED` if any of its transactions is in an active `match_items` row (impossible while the import is failed, since runs are blocked).

Run progress (SSE, `routes/runs.ts`): 404 before streaming for an unknown run; then `reply.hijack()` and raw headers `text/event-stream`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no` (headers already set by hooks, e.g. CORS, are copied). Event `progress`, data `{ runId, status, phases: [{ phase, kind, done, total, failed }] }` (one grouped query on `jobs_run_idx`), sent at once and then whenever it changes; the server polls every 1 s with one short query (no pool client held between polls, no LISTEN/NOTIFY). A `: ping` comment is written every 20 s (`progressPingMs`) so idle proxies keep the connection. The stream ends when the run is `completed|partial|failed`. A client disconnect (`close`) clears the poll timer and the ping interval (tested: no progress query after the disconnect, every pool client idle); `app.close()` ends open streams in a `preClose` hook so shutdown never waits for a run.

Export (`routes/reports.ts`): refused with 409 `campaign_running` while the campaign is `running` (pages are separate queries with no snapshot, so a run rewriting matches could mix two states). Keyset pages of 5 000 matches (`matchesPage`, the same query as the matches listing, one pool query per page, no client held across pages) produced by an async generator wrapped in `Readable.from(..., { objectMode: false })`, so the next page is only read when the socket drains (backpressure); a client disconnect stops the generator. A query error mid-stream (headers already sent) destroys the stream; Fastify then destroys the socket and logs it, so the client sees an aborted transfer, never a clean, truncated 200 (tested for CSV and JSON). Each item's transaction is read by a correlated `LATERAL (... WHERE t.id = mi.transaction_id OFFSET 0)`: on tables without statistics (a run has just filled `match_items`) a plain join was planned as a hash join over a seq scan of `transactions` per match (one 5 000-match page of a 12k-row campaign: 5.6 s, quadratic); with it, 50 ms (one PK probe per item). `csv` (`text/csv`, attachment): one line per match, columns `match_id, status, kind, pass, score, ledger_ids, bank_ids, ledger_external_ids, bank_external_ids, currency, ledger_amount_minor, bank_amount_minor` (multi-valued cells joined with `|`, amounts = bigint sums per side as decimal strings; every match status, items active or not). RFC 4180 quoting (comma, quote, CR, LF; quotes doubled). Formula-injection hardening: a cell starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'`, except a plain number (`^-?\d+(\.\d+)?$`, e.g. a negative amount), which spreadsheets never evaluate. `json` (`application/json`): one JSON array, written incrementally, of the same objects as the matches listing. Measured over HTTP (server and client in one process, so the client's decoding counts too), 150k matches / 300k transactions: CSV RSS delta 28-31 MB, JSON 39-61 MB (test bound 100 MB each).

Listing query plans (migration `005_api_indexes.sql`): `transactions (campaign_id, side, id)`, `matches (campaign_id, id)`, `matches (campaign_id, status, id)` (replaces `matches_campaign_status_idx`, same name and prefix, so `campaignCounts` is still served), `anomalies (campaign_id, id)`, `anomalies (campaign_id, type, id)`. Without them every listing walked the primary key and filtered other campaigns out (200k rows removed for one page of a small campaign, 86 ms).
- Transactions (R29): imports cluster ids by side (all ledger rows, then all bank rows), so a side filter on an id-ordered range would read the other side first. `transactionsPage` reads one side as a `(campaign_id, side, id)` range; without a side filter it is `UNION ALL` of the two side ranges (each `LIMIT n`), then a top `ORDER BY id LIMIT n` that sorts at most 2n rows. Each branch writes the side as `side BETWEEN 'x' AND 'x'` and orders by `(side, id)`: with `side = 'x'` the planner treats side as a constant, so `ORDER BY id` is equivalent and, for a campaign holding most of the table, it walked the PK and filtered on side (first bank page: 100k ledger rows removed, 8 ms at 200k). With the range, only the composite index gives the order without a sort. A Merge Append over `ORDER BY id` branches is impossible for that same reason, hence Append + the small top sort.
- The `matched` EXISTS (`MATCHED_SQL`) carries `OFFSET 0`: without it the planner hashed the whole `match_items x matches` join for the per-row `matched` column (seq scans, 65-86 ms per page). With it, each row is one `match_items_active_tx_uq` probe plus a `matches` PK lookup. `matched=true|false` is a filter on the side range: it reads rows until the page fills, so its cost grows as the qualifying share shrinks.
- EXPLAIN (ANALYZE, BUFFERS) at 200k transactions of one campaign, loaded ledger then bank (+ a 2k-row campaign after it), 80% matched with the unmatched 20% at the end of each side, VACUUM ANALYZE, page of 100:

| listing | plan | time |
|---|---|---|
| unfiltered, first page | 2 x Index Scan `transactions_campaign_side_idx` (Index Cond campaign, side; 101 rows each) -> Append -> Sort (202 rows) | 0.49 ms |
| `side=bank`, first page | Index Scan `transactions_campaign_side_idx`, Index Cond (campaign, side), 5 buffers | 0.29 ms |
| `side=bank`, cursor mid-bank | same, `id > cursor` in the Index Cond | 0.30 ms |
| `matched=false`, first page | 2 side ranges, NOT EXISTS filter, 80 000 rows removed per side (worst case: all unmatched rows last) | 258 ms |
| `side=bank&matched=false` | one side range, 80 000 removed | 123 ms |
| `matched=true` | 2 side ranges, EXISTS filter | 0.32 ms |
| small campaign, unfiltered | 2 side ranges | 0.22 ms |

  Earlier measures, same setup without the side clustering: matches `status=proposed` 1.0 ms (`matches_campaign_status_idx`, cursor in the Index Cond), anomalies `type=date_gap` 0.13 ms (`anomalies_campaign_type_idx`), one 5 000-match export page 51 ms. Cost for Task 19: `transactions_campaign_side_idx` is a fourth index on the hot table (int8, text, int8), maintained during COPY; build it after the load with the 002/003 indexes. Known risk (not fixed): right after a run, without statistics on `matches`, the outer page of `matchesPage` was planned as a bitmap scan of the whole campaign + sort (instead of the `(campaign_id, id)` range). That cost is per page and proportional to the campaign's matches, so an ANALYZE after a run (Task 19) matters for large exports.

Security and limits: no authentication or authorization (explicit non-goal; deploy behind a trusted network or gateway). CORS off unless `CORS_ORIGIN` is set (comma-separated origins; the web app, Task 20, sets it). No helmet. Logging: Fastify's pino logger in `main.ts` with `loggerOptions()` (LOG_LEVEL; off in tests). Metrics: `buildServer(..., { metrics })` adds an `onResponse` hook and `GET /metrics` (see "Observability").

Run: `pnpm --filter @reconcile/api start` (`tsx src/main.ts`, R16; `dev` = `tsx watch`). Env (validated with zod, `src/config.ts`, exit 1 on error; an empty value counts as unset): `DATABASE_URL` (required), `UPLOAD_DIR` (required, created on the first upload), `HOST` (127.0.0.1), `PORT` (3000), `UPLOAD_MAX_BYTES` (10 GiB), `CORS_ORIGIN` (none), `API_POOL_MAX` (10). `main.ts` runs `runMigrations` at start (advisory-locked, so it is safe alongside other migrators), listens, and on SIGTERM/SIGINT closes the server (in-flight requests finish, SSE streams end) and the pool, then exits 0 (1 if the shutdown itself fails, logged); a second signal forces exit. Jobs are executed by `apps/worker`, run separately.

## apps/worker

Runtime (`src/runtime.ts`): `runWorker({ pool, handlers, concurrency, leaseSeconds, maxAttempts, pollMs, signal })` starts one async loop per slot (0..concurrency-1), each with a unique `workerId` `<pid>-<slot>`. A slot loop: `claimNext` -> run the handler registered for `job.kind` -> `complete`; a throwing handler -> `fail` (requeue until `maxAttempts`, then failed); a kind with no handler -> `fail` with `no handler for kind <kind>`. When no job is claimable the slot sleeps `pollMs` (abortable); a claim error is logged on one line and retried after `pollMs`.
- Run completion (R24): after every job that has a `run_id` (completed, failed or requeued), the slot calls `refreshRunStatus(runId)` (best effort, error logged). It is a no-op while any job of the run is queued/running, so the call that follows the last terminal job (normally `finalize`, phase 6) moves the run to `completed`/`partial`/`failed` and the campaign out of `running`. It lives in the runtime, not in the finalize handler, because the finalize job is still `running` while its handler runs. Not covered: a job failed by lease expiry inside `claimNext` (no slot ends it), refreshed only by the next job end of that run.
- Heartbeat: while a handler runs, `heartbeat` fires every `leaseSeconds/3` seconds (timer cleared in a `finally`). If it returns false (lease lost) a warning is logged; the handler still finishes and `complete`/`fail` are then no-ops.
- Graceful shutdown: on `signal` abort no new job is claimed, in-flight handlers are awaited, and `runWorker` resolves once every slot has ended. `main.ts` wires SIGTERM/SIGINT to the AbortController.
- Handlers receive `JobContext { pool, logger, workerId, metrics? }` (`Logger` = `info/warn/error(obj, msg?)` + optional `child`; default pino JSON, `createLogger`). Per job, `ctx.logger` is `logger.child({ runId, jobId, kind })`. Observability: see "Observability". The registry is the `handlers` object in `src/handlers/index.ts` (also exported from the package index); tasks register job kinds there.
- Shutdown caveats: handlers receive no abort signal yet, so a handler that ignores shutdown delays it indefinitely; a second SIGINT/SIGTERM exits immediately (code 130/143). If `complete` itself errors after a successful handler, it is logged and the job is left to lease expiry (at-least-once), never failed. Pool size is `concurrency * 2 + 3` (query + heartbeat connection per slot, + the queue lag sampler). Config is validated by `parseWorkerConfig` (`config.ts`): integers >= 1, DATABASE_URL required, otherwise exit 1.
- Config env vars (`main.ts`): `DATABASE_URL`, `WORKER_CONCURRENCY` (2), `WORKER_LEASE_SECONDS` (60), `WORKER_MAX_ATTEMPTS` (3), `WORKER_POLL_MS` (500), `WORKER_METRICS_PORT` (9464), `WORKER_METRICS_HOST` (127.0.0.1), `LOG_LEVEL` (info), `OTEL_EXPORTER_OTLP_ENDPOINT` (unset = no tracing). Start: `pnpm --filter @reconcile/worker start` (`tsx src/main.ts`, since workspace packages are consumed as TypeScript source).

### worker / pass 1 — exact (`src/passes/pass1.ts`)

`runPass1(ctx, job): Promise<{ matched }>`, registered as job kind `pass1`, params `{ bucket }`.
- Loads the run's `rule_snapshot` (`campaign_runs` by `job.runId` + campaign, parsed with `parseRuleSet`); unknown run or a bucket outside `0..rules.buckets-1` throws.
- One transaction: `pg_advisory_xact_lock(727011, hashtext(jobId))` (two copies of the same job, e.g. after a lost lease, serialize instead of colliding on the unique index), `DELETE FROM matches WHERE job_id = $job AND status = 'auto'` (items cascade; a match validated meanwhile is kept and its rows stay excluded), then one statement `PASS1_SQL`. Re-running a job gives the same pairs.
- `PASS1_SQL` (set-based, no per-row round trip): two CTEs read the ledger and bank slices `(campaign_id, side, bucket)` with `reference_norm <> ''` and `NOT EXISTS` an active `match_items` row (keeps validated matches on relaunch), each numbering rows `row_number() OVER (PARTITION BY currency, amount_minor, reference_norm, booked_on ORDER BY id)`; they join on key + rn (ordinal, deterministic pairing; the excess of a side stays for later passes). A materialized CTE assigns `nextval('matches_id_seq')` in ledger-id order, then a data-modifying CTE inserts `matches` (pass 1, score 1, `auto`, `one_to_one`, run/job ids) and the main INSERT writes the two `match_items` (`active`).
- Planner robustness: the `NOT EXISTS` carries `OFFSET 0` (stays a correlated SubPlan, one probe of `match_items_active_tx_uq` per candidate) and the transaction runs `PASS_SETTINGS` (`src/passes/sql.ts`, alias `PASS1_SETTINGS`: `SET LOCAL enable_seqscan = off`, `jit = off`). The transaction itself (settings, advisory lock, delete own auto matches, statement; a failed ROLLBACK discards the connection) is `replaceJobMatches` in `sql.ts`, shared with pass 2. Reason: jobs of one run plan against `match_items` statistics that are stale while the run fills the table (empty after a TRUNCATE / at the first run); the planner then picked a seq scan of `match_items` per candidate or a nested loop over a materialized copy, which is quadratic. Observed at 10M rows with 4 workers: two buckets ran for over an hour (CPU-bound) until killed; with the settings every candidate is an index probe whatever the stats.
- Bucket = hash of (currency, amount), both in the key: both rows of an exact pair are always in the same bucket, so bucket jobs never compete for a transaction and run concurrently without locks or deadlocks (each only deletes its own `job_id`).
- Empty references never match in pass 1. On the bench generator truth (20k rows, seed 7) pass 1 matches every `exact` pair (the bank line of a `duplicate` unit pairs with the lower-id ledger copy) and nothing else (precision 100%).

#### pass 1 query plan (`EXPLAIN (ANALYZE, BUFFERS)`)

Setup: Apple M1 Max, 32 GB, Postgres 17.11 in Docker (`postgres:17` defaults: shared_buffers 128MB, work_mem 4MB), synthetic data from `src/passes/synthetic.ts` (SQL `generate_series`, both sides, 64 buckets, ~58% of rows in exact pairs, unique references, bank ids shuffled). Numbers are a single sequential worker unless stated.

Before (only `(campaign_id, side, bucket)`), 10M rows, one bucket (~156k rows), after VACUUM:
```
Merge Join (key) + Join Filter rn = rn
  WindowAgg <- Sort (currency, amount_minor, reference_norm, booked_on, id)  [spills: temp read=487]
    Nested Loop Anti Join
      Index Scan using transactions_campaign_side_bucket_idx   Buffers: read=52279  (heap pages)
      Index Only Scan using match_items_active_tx_uq
  (same for the other side: read=51431)
```
After (`transactions_pass1_idx`), same query:
```
Merge Join (key) + Join Filter rn = rn          -- no Sort: index order = partition key, id
  WindowAgg
    Nested Loop Anti Join
      Index Only Scan using transactions_pass1_idx  Heap Fetches: 0  Buffers: hit=53531 read=1069
      Index Only Scan using match_items_active_tx_uq (one probe per candidate)
```
The candidate read drops from ~52k heap pages per side and bucket (a bucket's rows are scattered over ~65% of the heap pages, so 64 buckets read the heap ~40 times) to a contiguous index range (~1k pages read), and both window sorts disappear. With an almost empty `match_items` (rolled back), the planner may use a hash anti join with a seq scan of `match_items`; with real data (the run's items present) it probes the partial unique index, as above.

| dataset | index | VACUUM | 64 buckets | median / max per bucket | tx/s |
|---|---|---|---|---|---|
| 1M | old | no | 10.2 s | 149 / 395 ms | 98k |
| 1M | old | yes | 10.1 s | 148 / 360 ms | 99k |
| 1M | new | no | 11.1 s | 161 / 492 ms | 90k |
| 1M | new | yes | 9.3 s | 139 / 346 ms | 108k |
| 10M | old | no | 164.9 s | 2447 / 5283 ms | 61k |
| 10M | old | yes | 137.7 s | 2057 / 5044 ms | 73k |
| 10M | new | no | 136.7 s | 2141 / 4831 ms | 73k |
| 10M | new | yes | 123.7 s | 1800 / 5075 ms | 81k |
| 10M | new (built after load), 4 workers | no | 39.4 s | 2088 / 5942 ms | 254k |
| 10M | new (built after load), 4 workers | yes | 26.7 s | 1488 / 4693 ms | 375k |
| 1M | new (built after load), 8 workers | yes | 2.2 s | 250 / 752 ms | 453k |

tx/s = transactions of the table / wall time of the 64 buckets. The 4-worker rows include `PASS1_SETTINGS`; the sequential rows were measured just before it was added (same plans there). All runs matched exactly the expected pairs (289,481 at 1M; 2,894,759 at 10M).

Where the time goes now (10M, one bucket, 2.19 s): candidate read + pairing ~0.94 s (of which ~0.5 s are the `match_items` anti-join probes), FK triggers ~0.55 s (`matches.campaign_id`, `matches.run_id`, `match_items.match_id`: ~2.5 µs per row each), inserts + `match_items` index maintenance the rest. Writes dominate, which is why the end-to-end gain is 10-17% at 10M although the read I/O drops ~50x; the read side matters most once the heap no longer fits in RAM.

Index cost (notes for Task 19): size 936 MB at 10M when maintained during load (722 MB when built after load) vs 63 MB for the old one; heap 1175 MB. Insert cost: the 10M SQL seed took 42 s with the old index, 134 s with the new one maintained, 27 s + 22 s `CREATE INDEX` when built after the load. Import benchmark (`packages/ingest` 500k-line perf test): 78k rows/s without 002, 63-66k rows/s with it (~-17%). So for the benchmark, load first, then `CREATE INDEX` (22 s at 10M) and `VACUUM ANALYZE transactions` before phase 1: VACUUM sets the visibility map that makes the scan index-only (without it the same plan does heap fetches; see the "no VACUUM" rows), and ANALYZE gives the planner the bucket sizes. Nothing in the app runs that VACUUM yet; autovacuum (insert threshold) eventually does.

### worker / pass 2 — tolerances (`src/passes/pass2.ts`)

`runPass2(ctx, job): Promise<{ matched }>`, registered as job kind `pass2`, params `{ month: 'YYYY-MM-01' }` (anything else throws). Rules from the run's `rule_snapshot`, `passes.tolerance` (`amountAbsMinor`, `amountPct`, `dateWindowDays` = w). Same transaction as pass 1 (`replaceJobMatches`: planner guard, per-job advisory lock, delete own `auto` matches, one statement `PASS2_SQL`); matches are `pass 2`, score `0.9`, `auto`, `one_to_one` (R8).
- Candidate pair (ledger l, bank b): both not in an active `match_items` row, same currency, same non-empty `reference_norm`, `|Δdays| <= w`, `|Δamount| <= max(amountAbsMinor, amountPct × |l.amount|)`. `amountPct` is a fraction (0.01 = 1%), bound as decimal text and computed in `numeric` (exact, no float, no rounding; amounts cast to numeric before subtracting, no bigint overflow).
- Unique candidate on both sides (ruling R19): a pair is matched only if its ledger has exactly one candidate bank and its bank has exactly one candidate ledger (`count(*) OVER (PARTITION BY ledger) = 1` and the same per bank). Any second in-tolerance candidate, however much worse, matches nothing (ambiguous, left to pass 3); no ranking, no tie-break, result independent of ids. Rows already in an active match never count as candidates.
- Ranges: the job owns (and only matches) ledgers booked in [m0, m1) (m1 = next month). Banks are read in [m0 - w, m1 + w) (all candidates of owned ledgers, so a bank 1 day into the next month matches from the previous month's job), and ledgers in [m0 - 2w, m1 + 2w) (every ledger competing for one of those banks, so an in-tolerance ledger of the adjacent month counts as a second candidate of a bank).
- Parity safety: jobs of one phase have months two or more calendar months apart, with a whole month (>= 28 days >= 2w, w <= 14) between them, so their write sets and their reads of rows the other may write never overlap; adjacent months run in different phases and the later one sees the earlier one's matches as excluded.
- Zombie execution: a duplicate run of a job after its lease expired (old worker still running) could recompute an earlier month after a later phase started; it fails safe: a conflicting insert hits `match_items_active_tx_uq` (23505), the transaction rolls back and the job is retried against the current state.
- Index: `transactions_pass2_idx (campaign_id, side, booked_on) INCLUDE (currency, reference_norm, amount_minor, id)` serves both date ranges index-only; the two sides are then merge/hash joined on (currency, reference_norm). `transactions_pass1_idx` leads with `bucket` (hash of the amount), useless for a tolerance. It is a second covering index on the hot table: at 1M rows 72 MB (same maintained during load or rebuilt) vs heap 117 MB and `transactions_pass1_idx` 93 MB maintained / 72 MB rebuilt. Task 19 must build the 002 and 003 indexes after the load, then `VACUUM ANALYZE transactions`.
- Ground truth: on the bench 20k dataset (seed 7, after pass 1) pass 2 matches every `amountDiff`/`dateShift` pair and nothing else (100% precision and recall); on the SQL synthetic 200k exactly the tolerance units.

#### pass 2 query plan (`EXPLAIN (ANALYZE, BUFFERS)`)

1M synthetic rows (`seedSynthetic`), pass 1 done, VACUUM ANALYZE, month 2024-06 (~26k ledger rows read, ~18.7k bank rows, 2,642 matches), `PASS_SETTINGS`, same machine as pass 1:
```
Merge Join (currency, reference_norm)  Join Filter: |Δdays| <= 3 AND |Δamount| <= GREATEST(100, |amount| * 0)
  Sort <- Index Only Scan using transactions_pass2_idx (bank, booked_on range)    Heap Fetches: 0  Buffers: hit=56129 read=222
            SubPlan: Index Only Scan using match_items_active_tx_uq (one probe per row)
  Sort <- Index Only Scan using transactions_pass2_idx (ledger, booked_on range)  Heap Fetches: 0  Buffers: hit=77991 read=264
-> Sort (bank id) + WindowAgg count, Sort (ledger id) + WindowAgg count   3,146 candidate pairs, quicksort in memory
Execution Time: 129 ms
```
Without `003` (only `transactions_pass1_idx`): same join, but the date bound is applied inside the whole (campaign, side) index slice: `read=5892` + `read=5975` pages, 271 ms; that slice grows with the table, the pass-2 range does not. All 25 months sequentially at 1M: 3.0 s (median 122 ms, max 149 ms per month, 63,156 matches; numbers after R19, the unique-candidate rule). Most buffer hits are the `match_items` probes. No 10M run yet (Task 19).

### worker / pass 3 — fuzzy, TypeScript (`src/passes/pass3.ts`, `src/passes/assign.ts`)

`runPass3(ctx, job, opts?): Promise<{ auto, proposed, ambiguous, oversizedBlocks, oversizedGroups }>` (`opts.page`: cursor fetch size, test hook), job kind `pass3`, params `{ month: 'YYYY-MM-01' }`, rules `passes.fuzzy` (w = `dateWindowDays`) of the run's `rule_snapshot`. Works on the residue: rows not in an active `match_items` row.
- Transaction: one job transaction (`inJobTransaction` in `sql.ts`: `PASS_SETTINGS`, per-job advisory lock); it deletes this job's `auto` and `proposed` matches (validated and rejected ones are kept) and its `open` anomalies with its `job_id` (R27: a resolved one survives and is not re-created, R26), then streams and inserts. Replay gives the same matches and anomalies. A `rejected` match's pairs are never proposed again (R25).
- Streaming: the month's ledger residue is read by a server-side cursor (`DECLARE ... CURSOR`, `FETCH 1000`) ordered `(currency, booked_on, id)`. Steps are data-defined, never by the fetch size: one step = the core ledgers of one (currency, day) d. Their competitors are the other unmatched, unblocked ledgers of that currency within [d - 2w, d + 2w], because two ledgers in range of one bank can be up to 2w apart. They come from a buffer: lookbehind kept in place, lookahead read from the cursor until day d + 2w is complete. Results are identical for any page size (tested with 1, 3, 50 and 1000, and with a seam case). Banks come from a sliding window per currency covering [d - w, d + w]. Only the days not yet read are fetched (`BANK_WINDOW_SQL`, `booked_on` range on `transactions_pass2_idx` + currency filter + `match_items` probe). Older days and the banks matched by this job are dropped. Banks matched by earlier blocks are dropped in memory. Inserts made earlier in the transaction are also visible to the next fetch.
- Memory: the ledger buffer (4w + 1 days of one currency) plus the bank window (2w + 1 days), never the whole month. It scales with residue rows per day and currency, not with the month length; it is to be measured at 10M density in Task 19. Measured: 100k ledger + 100k bank residue rows in a single month (2.7k rows/day/currency): RSS delta 153-175 MB, 7.5 s; live heap after a forced GC ~40 MB. The rest is GC lag, so per-step temporaries are kept small: no copy of the buffer per step, competitors are scanned in place, and `splice` is used for eviction. A naive lookahead (filtered and sorted copies of the buffer per step) measured 208 MB.
- 1:1 candidates: same currency, `|Δdays| <= w`, and `|Δamount| <= amountBound`. amountBound is the largest delta that can still reach `proposeScore` when every other component is 1 (default: 429 minor units, since 0.65 + 0.35 x amount must reach 0.70). It is an exact pre-filter (null, so no bound, when the other weights alone reach proposeScore). The window is sorted by amount and searched by binary search. More than `maxBlockSize` candidates for one ledger -> `oversizedBlocks` + 1, an `ambiguous` anomaly `{reason: 'oversized_block', candidates, maxBlockSize}`, and no match for that ledger.
- Scoring: `scoreCandidate`. Only pairs with score >= `proposeScore` are candidates. Status: >= `autoAcceptScore` -> `auto`, else `proposed`. A proposed match is active and occupies its rows like an auto match. Without a reference on both sides, the score is at most 0.80 with the default weights, so such pairs are never auto.
- Competitors: their pairs are scored only against the banks that are candidates (>= proposeScore) of a core ledger. `assignBlock` runs on core plus competitor pairs, and only core ledgers are matched. A competitor's clearly better pair can take a bank first; that competitor is decided on its own day. An ambiguous group containing a core ledger -> anomaly, and all its rows (competitors included) are blocked. A group without a core ledger is left to its own day.
- `assignBlock(pairs, cfg)` (pure): greedy by descending score, ties broken by lowest ledger id then lowest bank id (numeric order), so the input order does not matter. The best remaining pair is accepted unless a remaining pair of the same ledger, or of the same bank (symmetric check), is within `ambiguityDelta` (gap < delta - 1e-9, so a gap of exactly delta is not ambiguous). Otherwise the pair and its rivals form one ambiguous group: every row in it is blocked, and one anomaly `{reason: 'ambiguous_pair', candidates}` is written. A perfect tie inside one row is a gap of 0, hence ambiguous. The id order only decides between pairs that do not compete, or when `ambiguityDelta` is 0. Hungarian assignment was not retained.
- Groups (R10), after 1:1, on unmatched and unblocked rows: first each ledger as the target of banks (`one_to_many`), then each bank sharing a key with a core ledger as the target of ledgers (`many_to_one`). The N:1 pool is every buffered ledger of the month (core, lookbehind and lookahead, any day) within w of the bank. Such members lie in [d - 2w, d + 2w], which is fully buffered, so the pool does not depend on the fetch size. Members of later days are marked used, and their own step skips them. Pool members are same currency, within w days, and share a non-empty `reference_norm` or `counterparty_norm` with the target. They have a non-zero amount of the target's sign and are smaller than it in absolute value (mixed-sign groups are not searched). The sum must be exact (bigint), over 2..`maxGroupSize` members. Search bound: an eligible pool of more than 20 members (`GROUP_POOL_MAX`) is not searched. Instead, `oversizedGroups` + 1, an anomaly `{reason: 'oversized_group', target, maxPool: 20}`, and the target is never group-searched again (it stays available for 1:1). Otherwise a DFS sorted by |amount| prunes as soon as the sum exceeds the target and stops at the second solution: at most 21,699 nodes per target. One solution -> one `matches` row plus N+1 `match_items`, with the fixed score `GROUP_SCORE = 0.9` (as pass 2, R8). The status rule is the same, so groups are `proposed` by default and become `auto` if a rule set has `autoAcceptScore <= 0.9`. Two or more solutions -> no match, the target is blocked, and an anomaly `{reason: 'ambiguous_group', target, groups}` is written. Two targets competing for the same members are not flagged: the first target, in order, takes them.
- Anomalies: `type 'ambiguous'`, `job_id`, `run_id`, sorted `transaction_ids`, `details` as above. `ambiguous` in the result counts the pair and group anomalies. Oversized ledgers (`oversizedBlocks`) and oversized group pools (`oversizedGroups`) are counted separately.
- Phase safety (parity, as pass 2): a job writes only ledgers of its month [m0, m1) and banks of [m0 - w, m1 + w), and reads nothing else. Same-phase months are a whole month (>= 28 days >= 2w) apart, so m1 + w <= m2 - w. Two concurrent jobs therefore never read or write each other's rows. The competitor buffer and group pools read only ledgers of the month.
- Planner guard: both reads use `NOT EXISTS (... OFFSET 0)` under `PASS_SETTINGS`, so there is one `match_items_active_tx_uq` probe per row and never an anti-join scan. EXPLAIN at 200k synthetic rows, with `match_items` truncated (stale stats): ledger cursor = `Bitmap Index Scan on transactions_pass2_idx` -> `Bitmap Heap Scan` + SubPlan probe -> `Sort (currency, booked_on, id)`; bank window = `Index Scan using transactions_pass2_idx` + SubPlan probe -> `Incremental Sort`. No seq scan.
- Known limits (documented choices):
  - Days are decided in order, greedily.
  - Competitor pairs only cover the core's candidate banks, so a competitor's own best bank outside them is not seen. Such a competitor L can take a core bank B with a clearly better score than the core ledger c. That removes c's rival on B, and c can then be accepted on another bank B3 although c-B and c-B3 were a near tie (e.g. 0.78 vs 0.75). This is a narrow ambiguous-accept path, not a conservative one. It is `auto` only if c-B3 >= `autoAcceptScore`.
  - Month-edge seam: the cursor is month-bounded, so ledgers of the adjacent month are not competitors. Ledgers on the 31st and on the 1st competing for one bank are never seen together (each is decided by its own month's job).
  - Banks blocked as ambiguous stay blocked for the rest of the job.
- Ground truth (bench 20k, seed 7, handlers pass1 -> pass2 -> pass3 by phase): fuzzyLabel 1226 / 1347 found (91%), all `proposed`; oneToMany 206 / 206 (`many_to_one`, `proposed`); 0 wrong matches; 80 `ambiguous` units -> 80 `ambiguous_pair` anomalies and no match on them. The generator's fuzzyLabel banks have no reference, so no pass-3 match is `auto` on this dataset.

### worker / finalize — anomalies & run_stats (`src/passes/finalize.ts`)

`runFinalize(ctx, job): Promise<void>`, job kind `finalize` (phase 6, params `{}`), rules = the run's `rule_snapshot`. One job transaction (`inJobTransaction`: `PASS_SETTINGS`, per-job advisory lock), set-based SQL only, nothing streamed to Node:
1. `DELETE FROM anomalies WHERE job_id = <this job> AND type <> 'ambiguous' AND status = 'open'`: replay re-creates the same set, never duplicates; resolved anomalies survive (R27) and are not re-created (R26). `ambiguous` anomalies belong to pass 3 (R4): finalize never creates, deletes or modifies them, it only counts them.
2. Residue: `CREATE TEMP TABLE finalize_residue ON COMMIT DROP` = transactions of the campaign in no active `match_items` row (so `proposed` rows are not orphans), under the planner guard (`NOT EXISTS (... OFFSET 0)`, one `match_items_active_tx_uq` probe per row; `transactions_pass2_idx` covers every column: index-only, `Heap Fetches: 0`). Then `SET LOCAL enable_seqscan = on` (the other statements have no `match_items` anti-join; they read the unindexed temp table or join whole sets) and `ANALYZE finalize_residue`.
3. Anomalies (all with `campaign_id`, `run_id`, `job_id`):
   - `duplicate` (R23), computed first into `finalize_dup` (temp table): within ONE side, two keys. The **content** key is (currency, amount_minor, booked_on, reference_norm, counterparty_norm, label_norm), used only when reference_norm is non-empty (an empty reference never equals an empty one). The second key is `dedup_key` (non-null). A row is a **copy** if a lower id shares one of its keys. One anomaly per copy: `transaction_ids = {copy}`, `details {of: lowest id of the group, key: 'content'|'dedup_key', groupSize}`. When both keys apply, the smaller `of` wins, then `content`. There are no id arrays and no caps: a group of n rows gives n-1 rows. Groups are per key and not merged transitively across keys. The original (lowest id) is never a duplicate anomaly. The cost of this rule: legitimate identical repeated payments (same amount, date, reference, counterparty and label on one side, e.g. two identical invoices paid the same day) are flagged as duplicates; the user dismisses them (`status`). The `dedup_key` alone (it hashes `external_id`) only caught re-imported lines, so it missed the bench generator's copies (new id).
   - `orphan_ledger` / `orphan_bank`: one per residue row that is **not a duplicate copy** (a copy is covered by its `duplicate` anomaly; an unmatched original is still an orphan), `transaction_ids = {id}`. Rows of a pass-3 ambiguity or of a rejected (inactive) match are orphans too.
   - `currency_diff`: residue ledger + bank with the same non-empty `reference_norm`, same `amount_minor`, `|Δdays| <= tolerance.dateWindowDays` (pass 2's window: "pass 1/2 would have matched it but for the currency") and different currencies; only unique pairs (each side has exactly one such candidate, like R19); multi-candidate cases are ignored, never turned into `ambiguous`. `details {ledger_currency, bank_currency, amount_minor, date_gap_days}`. Both rows are also orphans.
   - `amount_diff` / `date_gap`: accepted matches (`auto`|`validated`, active items) with `sum(bank) - sum(ledger) <> 0` / `max(booked_on) - min(booked_on) <> 0` (groups included); one anomaly per match and type, `transaction_ids` = all its rows, `details {match_id, amount_delta_minor, date_gap_days}`. Pass-1 matches are skipped (equal amount and date by construction). Anomaly types may overlap (a duplicate row can also be an orphan).
4. `run_stats` upsert (`ON CONFLICT (run_id)`): `imported`, `matched`, `unmatched` (`campaignCounts`, R22), `anomalies` = all anomalies of the run (pass-3 ones included), `match_rate` (0 when nothing imported), `duration_ms` = now - run `started_at` (the run is not finished yet).

The run status is then refreshed by the runtime (see Runtime above). Run with a failed job (e.g. a pass-2 month): finalize still runs (failed is terminal for the phase barrier) and the run ends `partial`.

Performance, 1M synthetic rows (`seedSynthetic` + dedup keys with 1% duplicates, passes 1-2 done, VACUUM ANALYZE, same machine as pass 1), `EXPLAIN (ANALYZE, BUFFERS)`:

| step | plan | time |
|---|---|---|
| residue | Index Only Scan `transactions_pass2_idx` (Heap Fetches 0) + SubPlan Index Only Scan `match_items_active_tx_uq` x 1M | 1.0-1.1 s |
| duplicate copies (`finalize_dup`, 10k copies) | two Parallel Seq Scans of transactions -> Sort (content key, text columns `COLLATE "C"`) / Sort (side, dedup_key "C"), external ~65 / ~57 MB -> WindowAgg min/count -> Unique | 1.7-2.0 s |
| duplicate insert | Seq Scan temp | 0.06 s |
| orphans (292k rows) | Seq Scan temp + anti-join `finalize_dup` + Sort; FK trigger `anomalies_campaign_id_fkey` ~0.65 s | 1.5-1.6 s |
| currency_diff | Merge Join temp x temp on (reference_norm, amount_minor) | 0.4 s |
| amount_diff / date_gap (63k) | Hash Join matches / match_items / transactions (seq scans) | 0.75-0.95 s |
| counts | parallel seq scans + hash join | 0.13-0.19 s |

Whole job 5.6 s at 1M (replay 5.7 s, identical anomaly counts). `COLLATE "C"` on the sorted text keys: byte order, same equality; the earlier dedup-only version went 3.2 s -> 1.8 s with it. With `enable_seqscan = off`, the match-diff and counts statements are no faster (1.0 / 0.29 s), so the guard is only kept for the residue. No new index (no `004`): the duplicate sorts are the only full reads without a usable index (one pass per key over the campaign); an index on either key would be a third large index on the hot table, paid at import time. Not measured at 10M (Task 19); expected roughly linear plus the sorts (n log n): ~1 min.

Ground truth (bench 20k, seed 7, passes 1 -> 2 -> 3 -> finalize through the registered handlers): `duplicate` 169 flagged = the 169 truth copies (precision 100%, recall 100%); `orphan_ledger` 1401 flagged, recall 100% of 1120 `orphanLedger`, extras = 160 `ambiguous` ledgers + 121 `fuzzyLabel` ledgers pass 3 missed (precision 80%, was 71% before R23 when the copies were orphans); `orphan_bank` 1400, recall 100% of 1199, extras = 80 `ambiguous` + 121 `fuzzyLabel` banks (precision 86%); `amount_diff` / `date_gap` = exactly the 611 `amountDiff` / 578 `dateShift` units (100% / 100%). Extra orphans are rows the engine legitimately left unmatched (ambiguous units are never matched by design; a fuzzyLabel pair pass 3 misses leaves both rows unmatched), never rows of a matched category.

## apps/web

## Infrastructure (Docker Compose)

Host ports are overridable via env vars: `POSTGRES_PORT` (default 5432), `PROMETHEUS_PORT` (default 9090), `GRAFANA_PORT` (default **3001**: 3000 is the API's default port; deviation from the plan's `:3000`). Images pinned: `postgres:17`, `prom/prometheus:v3.5.0`, `grafana/grafana:12.2.0`.

## Observability

Code (R13): `packages/core/src/observability.ts`, factories only (no global registry, no timer at import): `createLogger`, `loggerOptions`, `createMetrics(registry?)`, `withJobSpan`, `initTracing`. Each process (worker, API) builds its own prom-client `Registry` (+ `collectDefaultMetrics` on it: `process_resident_memory_bytes`, heap, GC, event loop...). core now depends on pino, prom-client, @opentelemetry/api, sdk-node and the OTLP/HTTP exporter (the SDK modules are only loaded by `initTracing`, via dynamic import).

| Metric | Type, labels | Definition |
|---|---|---|
| `reconcile_import_rows_total` | counter | transactions COPYed by import jobs, incremented after each batch commit (`importFile` `onBatchCommitted(batches, rows)`); rejected lines (`import_errors`) excluded |
| `reconcile_pass_duration_seconds` | histogram `{pass}` (pass1, pass2, pass3, finalize) | wall time of a successful pass job's handler (runtime); buckets 10 ms ... 1 h |
| `reconcile_pass_rows_resolved_total` | counter `{pass}` | transactions resolved by a job, counted after its transaction committed: pass1/pass2 = 2 per 1:1 match; pass3 = members of the new auto + proposed matches (2 per 1:1, N+1 per group); finalize = orphan anomalies inserted (1 transaction each). A replayed job counts again |
| `reconcile_jobs_total` | counter `{kind,status}` | per execution: `done` (handler ok and `complete` ok), `retried` (handler threw, attempts < max, requeued), `failed` (handler threw at max attempts, incl. missing handler), `lease_lost` (heartbeat returned false; once per job, in addition to its final outcome). Leases expired inside `claimNext` are not counted |
| `reconcile_job_queue_lag_seconds` | gauge | age (since `created_at`) of the oldest queued job claimable now (same phase-barrier predicate as `claimNext`), 0 when none; sampled by the worker every 5 s (`QUEUE_LAG_SQL`, `queueLagSeconds`, db/jobs.ts). Index-served: Index Scan `jobs_claim_idx` (status = queued) + barrier probe on `jobs_run_idx`, 0.14 ms with 20k finished jobs. A claimable job enqueued with its run counts from the run start |
| `reconcile_http_request_duration_seconds` | histogram `{method,route,status}` | API only; `route` = Fastify route pattern (`/campaigns/:id`), `unmatched` for 404s without a route |
| defaults | | prom-client `collectDefaultMetrics` |

No label ever holds an id (run, job, campaign): tested by regex over the exposition.

Logs: pino JSON on stdout, level `LOG_LEVEL` (default info). Worker job lines carry `runId`, `jobId`, `kind` (child logger); API = Fastify request logs with the same options.

Tracing: `withJobSpan` wraps each handler in a span `job <kind>` (attributes `job.id`, `run.id` when set, `job.kind`, `job.attempt`; status ERROR + exception on failure). `initTracing(serviceName)` (worker and API `main.ts`) starts the OpenTelemetry NodeSDK with an OTLP/HTTP trace exporter only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (no metrics/logs readers, no auto-instrumentation); otherwise `@opentelemetry/api` stays a no-op. The API starts the SDK but emits no spans of its own yet. No tracing backend in compose: point it at Jaeger (`docker run -p 4318:4318 -p 16686:16686 jaegertracing/all-in-one`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`) or Tempo/an OTel collector on 4318.

Endpoints: API `GET /metrics` (when `metrics` is passed; hidden from OpenAPI). Worker: `src/metricsServer.ts`, node:http, `GET /metrics` on `WORKER_METRICS_HOST` (127.0.0.1) : `WORKER_METRICS_PORT` (9464; `0` = ephemeral; `''` or `off` = disabled; else 0..65535 or exit 1), closed after `runWorker` resolves on shutdown. The worker pool gets one more connection for the lag sampler.

Stack: `docker compose up -d prometheus grafana` (apps on the host via tsx, R16). `observability/prometheus.yml` scrapes `host.docker.internal:3000` (job `reconcile-api`) and `:9464` (`reconcile-worker`) every 15 s; `extra_hosts: host.docker.internal:host-gateway` for Linux, where the apps must listen on 0.0.0.0 (`HOST`, `WORKER_METRICS_HOST`) since the traffic comes from the bridge (Docker Desktop reaches 127.0.0.1-bound ports). Grafana (http://localhost:3001, admin / `GRAFANA_ADMIN_PASSWORD`, dev default `reconcile`, anonymous access and sign-up off) is provisioned from files: datasource `Prometheus` (uid `prometheus`) and the `Reconcile` dashboard (`observability/grafana/dashboards/reconcile.json`, folder Reconcile): rows resolved per pass (rate), pass duration p50/p95, process RSS per scrape job, queue lag, jobs by status, import rows/s, HTTP p95 by route. `packages/core/src/observability.test.ts` checks every panel expr only uses metrics of `createMetrics` (drift guard).
