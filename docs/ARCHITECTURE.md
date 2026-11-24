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

## packages/ingest

## packages/bench

## apps/api

## apps/worker

## apps/web

## Infrastructure (Docker Compose)

Host ports are overridable via env vars: `POSTGRES_PORT` (default 5432), `PROMETHEUS_PORT` (default 9090), `GRAFANA_PORT` (default 3000).
