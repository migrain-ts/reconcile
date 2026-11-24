# Architecture de Reconcile

## packages/core

### core / normalisation (`src/normalize.ts`, `src/types.ts`)

All functions are pure and deterministic. Money is `bigint` minor units; no floats anywhere.

- `currencyExponent(code)`: ISO 4217 minor-unit exponent (JPY 0, EUR 2, BHD 3...). Unknown code throws.
- `parseAmount(input, opts, currency)`: string manipulation + `BigInt` only. Handles thousand separator, `-`/`+`, optional `(12.50)` negatives. Throws on garbage or more decimals than the currency exponent (never rounds).
- `parseDate(input, format)`: returns `YYYY-MM-DD`; throws on nonexistent dates (2025-02-30), leap years respected.
- `normalizeText`: strip accents (NFD), lowercase, non-alphanumerics collapse to one space, trimmed. `''` stays `''`.
- `normalizeReference`: strip accents, uppercase, alphanumerics only. `''` stays `''`.
- `bucketOf(currency, amountMinor, buckets)`: stable sha1-based hash, `0 <= b < buckets`.
- `computeDedupKey(tx)`: sha1 hex over the normalised fields (JSON-encoded, so field boundaries are unambiguous).

## packages/db

## packages/ingest

## packages/bench

## apps/api

## apps/worker

## apps/web

## Infrastructure (Docker Compose)

Host ports are overridable via env vars: `POSTGRES_PORT` (default 5432), `PROMETHEUS_PORT` (default 9090), `GRAFANA_PORT` (default 3000).
