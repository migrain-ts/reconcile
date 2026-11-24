-- Pass 2 (tolerances) reads, per month job, both sides by booked_on range (ledger month +-2*window,
-- bank month +-window) and joins them on (currency, reference_norm). transactions_pass1_idx
-- leads with bucket (hash of currency+amount), useless once the amount may differ. This index
-- serves the date ranges; the INCLUDE columns make the scan index-only (after VACUUM).
-- It is a second covering index on the hot table (1M rows: 72 MB vs heap 117 MB, pass1_idx 72-93 MB):
-- the benchmark (Task 19) must build the 002 and 003 indexes after the load, then VACUUM ANALYZE.
-- Evidence: docs/ARCHITECTURE.md, "pass 2 query plan".
CREATE INDEX transactions_pass2_idx ON transactions
  (campaign_id, side, booked_on) INCLUDE (currency, reference_norm, amount_minor, id);
