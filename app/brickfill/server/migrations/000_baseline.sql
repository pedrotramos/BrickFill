-- 000_baseline: the tables the app has always created at start-up, one block per former ddl() in
-- server/routes/<name>-routes.ts, copied verbatim ({{app}} stands for the former ${S}). Every statement is idempotent,
-- so an existing database and a fresh one converge on the same schema. Later migrations are expand-only.

-- catalog-routes.ts
CREATE SCHEMA IF NOT EXISTS {{app}};

CREATE TABLE IF NOT EXISTS {{app}}.product_review (
    product_ean TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED')),
    assignee TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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

CREATE TABLE IF NOT EXISTS {{app}}.audit_event (
    id BIGSERIAL PRIMARY KEY,
    product_ean TEXT NOT NULL,
    event_type TEXT NOT NULL,
    field_key TEXT,
    before_value TEXT,
    after_value TEXT,
    reason TEXT,
    actor TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE INDEX IF NOT EXISTS audit_event_product_idx
    ON {{app}}.audit_event (product_ean, created_at DESC);

-- Manual evidence: linked to the human edit it supports, or to the AI value when override_id is NULL.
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
    CHECK (screenshot_path IS NOT NULL OR (source_url IS NOT NULL AND excerpt IS NOT NULL))
  );

CREATE INDEX IF NOT EXISTS attribute_evidence_active_idx
    ON {{app}}.attribute_evidence (product_ean, attribute_code, active);

-- Stable identity of the actor (the Databricks user id), next to the e-mail kept in actor.
ALTER TABLE {{app}}.audit_event ADD COLUMN IF NOT EXISTS actor_id TEXT;

-- At most one active edit per product and attribute. Duplicates left by concurrent edits before this rule are
-- resolved first: the most recent edit stays active and the others are deactivated, with an audit event.
WITH ranked AS (
     SELECT id, ROW_NUMBER() OVER (
       PARTITION BY product_ean, attribute_code ORDER BY created_at DESC, id DESC
     ) AS position
     FROM {{app}}.attribute_override WHERE active = TRUE
   ), superseded AS (
     UPDATE {{app}}.attribute_override o SET active = FALSE
     FROM ranked r WHERE o.id = r.id AND r.position > 1
     RETURNING o.product_ean, o.attribute_code, o.value
   )
   INSERT INTO {{app}}.audit_event
     (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
   SELECT product_ean, 'ATTRIBUTE_OVERRIDE_SUPERSEDED', 'attribute.' || attribute_code, value, NULL,
          'Concurrent edit deactivated: the most recent edit wins.', 'system', 'system'
   FROM superseded;

CREATE UNIQUE INDEX IF NOT EXISTS attribute_override_one_active_idx
    ON {{app}}.attribute_override (product_ean, attribute_code) WHERE active;

-- The enrichment run a decision was made on, and the run of the AI value a manual evidence supports (NULL on an
-- edit's evidence and on rows saved before this column): a new run needs a new decision and new evidence.
ALTER TABLE {{app}}.product_review ADD COLUMN IF NOT EXISTS run_id TEXT;

ALTER TABLE {{app}}.attribute_evidence ADD COLUMN IF NOT EXISTS run_id TEXT;

-- settings-routes.ts
CREATE SCHEMA IF NOT EXISTS {{app}};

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
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE INDEX IF NOT EXISTS settings_event_created_idx ON {{app}}.settings_event (created_at DESC);

-- revision of the versioned record a change produced (category templates, attribute requirements)
ALTER TABLE {{app}}.settings_event ADD COLUMN IF NOT EXISTS revision INT;

CREATE INDEX IF NOT EXISTS settings_event_scope_idx ON {{app}}.settings_event (scope, scope_id, created_at DESC);

-- category-templates-routes.ts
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

-- attribute-requirements-routes.ts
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

-- agent-instructions-routes.ts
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

-- enrichment-routes.ts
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
