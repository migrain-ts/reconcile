-- Money is bigint (minor units). Ids are bigserial (pg returns int8 as string).
CREATE TABLE source_profiles (
  id bigserial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  mapping jsonb NOT NULL DEFAULT '{}',
  date_format text,
  decimal_separator text,
  sign_convention text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rule_sets (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  version int NOT NULL DEFAULT 1,
  definition jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE TABLE campaigns (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','ready','running','completed','partial','failed')),
  rule_set_id bigint REFERENCES rule_sets(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE campaign_runs (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','partial','failed')),
  rule_snapshot jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaign_runs_campaign_idx ON campaign_runs (campaign_id);

CREATE TABLE imports (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id),
  side text NOT NULL CHECK (side IN ('ledger','bank')),
  sha256 text NOT NULL,
  file_path text,
  source_profile_id bigint REFERENCES source_profiles(id),
  rows_committed bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, side, sha256)
);

CREATE TABLE import_errors (
  id bigserial PRIMARY KEY,
  import_id bigint NOT NULL REFERENCES imports(id),
  line_no bigint,
  message text NOT NULL,
  raw text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX import_errors_import_idx ON import_errors (import_id);

-- Hot table: no FK on campaign_id / import_id (COPY speed at 10M rows).
CREATE TABLE transactions (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL,
  import_id bigint,
  side text NOT NULL CHECK (side IN ('ledger','bank')),
  external_id text,
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  booked_on date NOT NULL,
  reference_norm text NOT NULL DEFAULT '',
  counterparty_norm text NOT NULL DEFAULT '',
  label_norm text NOT NULL DEFAULT '',
  dedup_key text,
  bucket smallint NOT NULL,
  raw jsonb
);
CREATE INDEX transactions_campaign_side_bucket_idx ON transactions (campaign_id, side, bucket);

CREATE TABLE matches (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id),
  run_id bigint REFERENCES campaign_runs(id),
  job_id bigint,
  pass int NOT NULL,
  score real NOT NULL,
  status text NOT NULL CHECK (status IN ('auto','proposed','validated','rejected')),
  kind text NOT NULL CHECK (kind IN ('one_to_one','one_to_many','many_to_one')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX matches_job_idx ON matches (job_id);
CREATE INDEX matches_campaign_status_idx ON matches (campaign_id, status);

-- No FK on transaction_id (hot insert path); the partial unique index is the integrity lock.
CREATE TABLE match_items (
  match_id bigint NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  transaction_id bigint NOT NULL,
  campaign_id bigint NOT NULL,
  side text NOT NULL CHECK (side IN ('ledger','bank')),
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX match_items_active_tx_uq ON match_items (transaction_id) WHERE active;
CREATE INDEX match_items_match_idx ON match_items (match_id);

CREATE TABLE anomalies (
  id bigserial PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id),
  run_id bigint,
  job_id bigint,
  type text NOT NULL CHECK (type IN
    ('orphan_ledger','orphan_bank','duplicate','amount_diff','currency_diff','date_gap','ambiguous')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed')),
  transaction_ids bigint[] NOT NULL DEFAULT '{}',
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX anomalies_campaign_status_idx ON anomalies (campaign_id, status);
CREATE INDEX anomalies_job_idx ON anomalies (job_id);

CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  run_id bigint,
  campaign_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('import','pass1','pass2','pass3','finalize')),
  phase int NOT NULL,
  params jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  attempts int NOT NULL DEFAULT 0,
  worker_id text,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_claim_idx ON jobs (status, phase, id);
CREATE INDEX jobs_run_idx ON jobs (run_id, status);

CREATE TABLE run_stats (
  run_id bigint PRIMARY KEY,
  imported bigint,
  matched bigint,
  unmatched bigint,
  anomalies bigint,
  match_rate real,
  duration_ms bigint
);
