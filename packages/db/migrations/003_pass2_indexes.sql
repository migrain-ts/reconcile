-- Pass 2 (tolerances) reads, per month job, both sides by booked_on range (ledger month +-2*window,
-- bank month +-window) and hash-joins them on (currency, reference_norm). transactions_pass1_idx
-- leads with bucket (hash of currency+amount), useless once the amount may differ. This index
-- serves the date ranges; the INCLUDE columns make the scan index-only (after VACUUM).
-- Evidence: docs/ARCHITECTURE.md, "pass 2 query plan".
CREATE INDEX transactions_pass2_idx ON transactions
  (campaign_id, side, booked_on) INCLUDE (currency, reference_norm, amount_minor, id);
