-- Tables the app creates at start-up in its own schema (the ddl() blocks of app/brickfill/server/routes/*-routes.ts),
-- which NODE_ENV=development skips. Kept in step by app/brickfill/server/dev/seed/baseline-drift.test.ts and replaced
-- by 000_baseline.sql of the migration runner (BE-2). Fresh-database form: the one-off repair of old duplicates in
-- catalog-routes.ts has nothing to repair here.
CREATE SCHEMA IF NOT EXISTS {{app}};

CREATE TABLE IF NOT EXISTS {{app}}.product_review (
  product_ean TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED')),
  assignee TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  run_id TEXT
);

CREATE TABLE IF NOT EXISTS {{app}}.attribute_override (
  id BIGSERIAL PRIMARY KEY,
  product_ean TEXT NOT NULL,
  attribute_code TEXT NOT NULL,
  attribute_name TEXT NOT NULL,
  value TEXT NOT NULL,
  reason TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS attribute_override_active_idx
  ON {{app}}.attribute_override (product_ean, attribute_code, active, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS attribute_override_one_active_idx
  ON {{app}}.attribute_override (product_ean, attribute_code) WHERE active;

CREATE TABLE IF NOT EXISTS {{app}}.audit_event (
  id BIGSERIAL PRIMARY KEY,
  product_ean TEXT NOT NULL,
  event_type TEXT NOT NULL,
  field_key TEXT,
  before_value TEXT,
  after_value TEXT,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id TEXT
);
CREATE INDEX IF NOT EXISTS audit_event_product_idx ON {{app}}.audit_event (product_ean, created_at DESC);

CREATE TABLE IF NOT EXISTS {{app}}.attribute_evidence (
  id BIGSERIAL PRIMARY KEY,
  product_ean TEXT NOT NULL,
  attribute_code TEXT NOT NULL,
  attribute_name TEXT NOT NULL,
  override_id BIGINT REFERENCES {{app}}.attribute_override (id),
  source_url TEXT,
  excerpt TEXT,
  note TEXT,
  screenshot_path TEXT,
  screenshot_sha256 TEXT,
  content_type TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_by TEXT,
  removed_at TIMESTAMPTZ,
  run_id TEXT,
  CHECK (screenshot_path IS NOT NULL OR (source_url IS NOT NULL AND excerpt IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS attribute_evidence_active_idx
  ON {{app}}.attribute_evidence (product_ean, attribute_code, active);

CREATE TABLE IF NOT EXISTS {{app}}.enrichment_request (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL,
  product_eans TEXT[] NOT NULL,
  requested_by TEXT NOT NULL,
  requested_by_id TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  state TEXT NOT NULL DEFAULT 'QUEUED',
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS enrichment_request_recent_idx ON {{app}}.enrichment_request (requested_at DESC);

CREATE TABLE IF NOT EXISTS {{app}}.category_template (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  match JSONB NOT NULL DEFAULT '{}'::jsonb,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  revision INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS {{app}}.app_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  content_language TEXT NOT NULL,
  catalog_language TEXT,
  content_profile TEXT NOT NULL DEFAULT 'default',
  market TEXT,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS {{app}}.category_settings (
  scope TEXT NOT NULL CHECK (scope IN ('department', 'category', 'subcategory')),
  scope_id TEXT NOT NULL,
  scope_name TEXT,
  content_language TEXT,
  content_profile TEXT,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope, scope_id)
);

CREATE TABLE IF NOT EXISTS {{app}}.settings_event (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  before_value JSONB,
  after_value JSONB,
  reason TEXT,
  actor TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revision INT
);
CREATE INDEX IF NOT EXISTS settings_event_created_idx ON {{app}}.settings_event (created_at DESC);
CREATE INDEX IF NOT EXISTS settings_event_scope_idx ON {{app}}.settings_event (scope, scope_id, created_at DESC);

CREATE TABLE IF NOT EXISTS {{app}}.attribute_requirement_override (
  subcategory_id TEXT NOT NULL,
  attribute_id TEXT NOT NULL,
  required BOOLEAN,
  revision INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subcategory_id, attribute_id)
);

CREATE TABLE IF NOT EXISTS {{app}}.agent_instruction_version (
  version SERIAL PRIMARY KEY,
  body TEXT NOT NULL CHECK (char_length(body) <= 4000),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  restored_from INT,
  reason TEXT,
  created_by TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_instruction_version_active_idx
  ON {{app}}.agent_instruction_version (active) WHERE active;
