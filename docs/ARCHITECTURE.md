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
- Tables: `source_profiles`, `rule_sets` (versioned definition jsonb), `campaigns`, `campaign_runs` (`rule_snapshot` jsonb), `imports` (`UNIQUE(campaign_id, side, sha256)`, `file_path`, `rows_committed`), `import_errors`, `transactions` (NormalizedTx columns + `campaign_id`, `import_id`, nullable `raw` jsonb that is NOT populated, for storage budget), `matches`, `match_items`, `anomalies` (types: orphan_ledger, orphan_bank, duplicate, amount_diff, currency_diff, date_gap, ambiguous; status open|accepted|dismissed), `jobs` (claim index on `(status, phase, id)`), `run_stats`.
- Integrity lock: `match_items` has a UNIQUE partial index on `(transaction_id) WHERE active`; a second active match on a transaction fails with `23505`.
- Indexes on `transactions`: only the PK and `(campaign_id, side, bucket)`. Matching indexes are added later from `EXPLAIN` evidence.
- FK decision: FKs on cold/low-volume links (campaigns, runs, imports, import_errors, matches, match_items.match_id). No FK on `transactions.campaign_id`/`import_id` nor `match_items.transaction_id` (hot, COPY/bulk insert speed at 10M rows); integrity there is enforced by the application and the partial unique index.
- Relations deliberately WITHOUT a foreign key: `transactions.campaign_id`, `transactions.import_id`, `match_items.transaction_id`, `matches.job_id`, `anomalies.run_id`, `anomalies.job_id`, `jobs.run_id`, `jobs.campaign_id`, `run_stats.run_id`. Where FKs exist the action is the default NO ACTION (deleting a campaign with dependents is blocked by design), except `match_items.match_id` (ON DELETE CASCADE).
- Packages are consumed as TS source (package `exports` point to `src/*.ts`, no build step): runtime consumers need a TS runner (tsx).
- Type convention: money is `bigint` minor units. `pg` returns int8 as a string and we keep that default (no global type parser): ids are strings, amounts are converted with `BigInt(str)`.

### db / test harness (`src/testing.ts`, `src/globalSetup.ts`)

- `withTestDb(fn)` (import from `@reconcile/db/testing`): creates a fresh database on a shared Postgres 17 testcontainer, runs migrations, calls `fn(pool)`, drops the database. The container is started once per vitest run by `@reconcile/db/globalSetup` (env `RECONCILE_TEST_PG_URL`); without that globalSetup it is started lazily once per process. Other packages can add `globalSetup: ['@reconcile/db/globalSetup']` to share one container.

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

## apps/worker

Runtime (`src/runtime.ts`): `runWorker({ pool, handlers, concurrency, leaseSeconds, maxAttempts, pollMs, signal })` starts one async loop per slot (0..concurrency-1), each with a unique `workerId` `<pid>-<slot>`. A slot loop: `claimNext` -> run the handler registered for `job.kind` -> `complete`; a throwing handler -> `fail` (requeue until `maxAttempts`, then failed); a kind with no handler -> `fail` with `no handler for kind <kind>`. When no job is claimable the slot sleeps `pollMs` (abortable); a claim error is logged on one line and retried after `pollMs`.
- Heartbeat: while a handler runs, `heartbeat` fires every `leaseSeconds/3` seconds (timer cleared in a `finally`). If it returns false (lease lost) a warning is logged; the handler still finishes and `complete`/`fail` are then no-ops.
- Graceful shutdown: on `signal` abort no new job is claimed, in-flight handlers are awaited, and `runWorker` resolves once every slot has ended. `main.ts` wires SIGTERM/SIGINT to the AbortController.
- Handlers receive `JobContext { pool, logger, workerId }` (`Logger` = `info/warn/error(obj, msg?)`, console default; pino plugs in later). The registry is the `handlers` object in `src/handlers/index.ts` (also exported from the package index); tasks register job kinds there.
- Shutdown caveats: handlers receive no abort signal yet, so a handler that ignores shutdown delays it indefinitely; a second SIGINT/SIGTERM exits immediately (code 130/143). If `complete` itself errors after a successful handler, it is logged and the job is left to lease expiry (at-least-once), never failed. Pool size is `concurrency * 2 + 2` (query + heartbeat connection per slot). Config is validated by `parseWorkerConfig` (`config.ts`): integers >= 1, DATABASE_URL required, otherwise exit 1.
- Config env vars (`main.ts`): `DATABASE_URL`, `WORKER_CONCURRENCY` (2), `WORKER_LEASE_SECONDS` (60), `WORKER_MAX_ATTEMPTS` (3), `WORKER_POLL_MS` (500). Start: `pnpm --filter @reconcile/worker start` (`tsx src/main.ts`, since workspace packages are consumed as TypeScript source).

## apps/web

## Infrastructure (Docker Compose)

Host ports are overridable via env vars: `POSTGRES_PORT` (default 5432), `PROMETHEUS_PORT` (default 9090), `GRAFANA_PORT` (default 3000).
