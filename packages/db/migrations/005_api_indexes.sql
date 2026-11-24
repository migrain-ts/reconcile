-- API keyset listings (apps/api): `WHERE campaign_id = $1 [AND filter = $2] AND id > $cursor ORDER BY id
-- LIMIT n` must be an index range, not a primary-key walk that filters out other campaigns' rows.
-- Evidence (200k transactions): docs/ARCHITECTURE.md, "api / listing query plans".
CREATE INDEX transactions_campaign_id_idx ON transactions (campaign_id, id);
CREATE INDEX matches_campaign_id_idx ON matches (campaign_id, id);
-- Same prefix as the index it replaces, so campaignCounts (campaign_id, status IN ...) is still served.
DROP INDEX IF EXISTS matches_campaign_status_idx;
CREATE INDEX matches_campaign_status_idx ON matches (campaign_id, status, id);
CREATE INDEX anomalies_campaign_id_idx ON anomalies (campaign_id, id);
CREATE INDEX anomalies_campaign_type_idx ON anomalies (campaign_id, type, id);
