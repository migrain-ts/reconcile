-- Pass 1 (exact) reads one (campaign, side, bucket) slice per job, partitioned by the exact key
-- and ordered by id. This index replaces (campaign_id, side, bucket): same prefix, so it serves
-- every former use, and the trailing key columns make the pass-1 scan index-only (once VACUUM has
-- set the visibility map) and already sorted for row_number() and the merge join (no sort, no
-- heap). Evidence: docs/ARCHITECTURE.md, "pass 1 query plan".
DROP INDEX IF EXISTS transactions_campaign_side_bucket_idx;
CREATE INDEX transactions_pass1_idx ON transactions
  (campaign_id, side, bucket, currency, amount_minor, reference_norm, booked_on, id);
