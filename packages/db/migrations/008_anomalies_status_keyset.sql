-- GET /campaigns/:id/anomalies?status=open (the web review queue, Task 22) pages
-- `WHERE campaign_id = $1 AND status = $2 AND id > $cursor ORDER BY id LIMIT n`: (campaign_id, status, id)
-- makes each page an index range (keyset rule, see 005). Same name and prefix as 001's
-- (campaign_id, status), so the worker's R26 probe (notResolvedAnomaly: campaign_id + status IN (...))
-- and getReport stay served (same pattern as matches_campaign_status_idx in 005).
DROP INDEX IF EXISTS anomalies_campaign_status_idx;
CREATE INDEX anomalies_campaign_status_idx ON anomalies (campaign_id, status, id);
