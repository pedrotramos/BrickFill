-- 030_runs (BE-6, design 4.5): the work queue the app fills and the enrichment job drains, and the job's run events.
-- Expand only and idempotent. Rolling back means deploying the previous version, which ignores everything added here.

-- The request is created before any Jobs run exists (the dispatcher starts the run later), so run_id can no longer be
-- required. Old rows keep their value; the old version of the app still writes one.
ALTER TABLE {{app}}.enrichment_request ALTER COLUMN run_id DROP NOT NULL;

ALTER TABLE {{app}}.enrichment_request
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS plan_id UUID,
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'USER'
    CHECK (source IN ('USER', 'DAILY_BATCH', 'OPERATOR')),
  ADD COLUMN IF NOT EXISTS collect_images BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;

-- A unique column constraint cannot be added "if not exists"; the index does the same and can.
CREATE UNIQUE INDEX IF NOT EXISTS enrichment_request_idempotency_key_idx
  ON {{app}}.enrichment_request (idempotency_key);

-- One row per product of a request. The app inserts and cancels; the job updates only state, stage, stage_at,
-- credits_actual, tokens_*, error_*, started_at, finished_at, job_run_id, run_id and attempt (a column-level grant).
CREATE TABLE IF NOT EXISTS {{app}}.work_item (
  id BIGSERIAL PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES {{app}}.enrichment_request (id),
  ean TEXT NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (state IN ('QUEUED', 'CLAIMED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'SKIPPED')),
  stage TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (stage IN ('QUEUED', 'SEARCH', 'CAPTURE', 'WRITE', 'VERIFY', 'IMAGES', 'DONE')),
  reserved_credits INT NOT NULL DEFAULT 0,
  credits_actual NUMERIC(8, 2),
  tokens_in BIGINT,
  tokens_out BIGINT,
  attempt INT NOT NULL DEFAULT 0,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  job_run_id BIGINT,
  run_id TEXT,
  error_code TEXT,
  error_params JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  stage_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

-- At most one open item per product: it replaces the advisory-lock race for "one open run per product" and makes a
-- retried request idempotent (the second insert fails and the plan reports ALREADY_OPEN).
CREATE UNIQUE INDEX IF NOT EXISTS work_item_one_open_per_ean
  ON {{app}}.work_item (ean) WHERE state IN ('QUEUED', 'CLAIMED', 'RUNNING');
CREATE INDEX IF NOT EXISTS work_item_claim_idx
  ON {{app}}.work_item (priority DESC, created_at) WHERE state = 'QUEUED';
CREATE INDEX IF NOT EXISTS work_item_request_idx ON {{app}}.work_item (request_id);
CREATE INDEX IF NOT EXISTS work_item_run_idx ON {{app}}.work_item (run_id) WHERE run_id IS NOT NULL;

-- Run-level facts of the job (started, finished, budget exhausted): job-owned, in the results schema, read by the
-- unified event log (040_events). The schema belongs to the job, so the app may not be allowed to create anything in
-- it: then this step leaves the table to the job (it creates the same table when a run starts) and the migration still
-- applies. Keep the columns in step with RunStore.ensure_event_table (a test compares the two).
DO $runs$
BEGIN
  IF to_regnamespace('{{results}}') IS NULL THEN
    CREATE SCHEMA {{results}};
  END IF;
  IF has_schema_privilege(to_regnamespace('{{results}}')::oid, 'CREATE') THEN
    CREATE TABLE IF NOT EXISTS {{results}}.run_event (
      id BIGSERIAL PRIMARY KEY,
      run_id TEXT NOT NULL,
      job_run_id BIGINT,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      kind TEXT NOT NULL,
      params JSONB NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX IF NOT EXISTS run_event_run_idx ON {{results}}.run_event (run_id, at);
  END IF;
END
$runs$;

-- The event log gains its run branch once run_event exists. On a fresh database 040 runs after this file and finds the
-- table; on a database where 040 is already applied the function is there and re-creates the view.
DO $refresh$
BEGIN
  IF to_regprocedure('{{app}}.refresh_event_log()') IS NOT NULL THEN
    PERFORM {{app}}.refresh_event_log();
  END IF;
END
$refresh$;
