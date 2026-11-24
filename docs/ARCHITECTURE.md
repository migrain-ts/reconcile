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

## packages/db

## packages/ingest

## packages/bench

## apps/api

## apps/worker

## apps/web

## Infrastructure (Docker Compose)

Host ports are overridable via env vars: `POSTGRES_PORT` (default 5432), `PROMETHEUS_PORT` (default 9090), `GRAFANA_PORT` (default 3000).
