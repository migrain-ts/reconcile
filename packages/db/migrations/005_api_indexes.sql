-- API keyset listings (apps/api, packages/db/src/readmodels.ts): `WHERE campaign_id = $1 [AND filter = $2]
-- AND id > $cursor ORDER BY id LIMIT n` must be an index range, not a primary-key walk that filters
-- out other campaigns' rows. Evidence: docs/ARCHITECTURE.md, "api / listing query plans".
-- transactions: (campaign_id, side, id) serves one side exactly (imports cluster ids by side, so a
-- side filter on (campaign_id, id) would walk the other side's whole range); the unfiltered listing
-- merges the two side ranges (UNION ALL -> Merge Append). It is the 4th index on the hot table,
-- maintained during COPY: the benchmark (Task 19) builds it after the load with 002/003.
CREATE INDEX transactions_campaign_side_idx ON transactions (campaign_id, side, id);
CREATE INDEX matches_campaign_id_idx ON matches (campaign_id, id);
-- Same prefix as the index it replaces, so campaignCounts (campaign_id, status IN ...) is still served.
DROP INDEX IF EXISTS matches_campaign_status_idx;
CREATE INDEX matches_campaign_status_idx ON matches (campaign_id, status, id);
CREATE INDEX anomalies_campaign_id_idx ON anomalies (campaign_id, id);
CREATE INDEX anomalies_campaign_type_idx ON anomalies (campaign_id, type, id);
