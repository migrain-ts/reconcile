-- Manual review (review.ts, resolveAnomaly): an anomaly resolved as accepted|dismissed keeps the
-- reviewer's note and the resolution time. Both stay NULL while the anomaly is open.
ALTER TABLE anomalies ADD COLUMN note text, ADD COLUMN resolved_at timestamptz;
