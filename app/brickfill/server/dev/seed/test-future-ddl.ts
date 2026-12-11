import type { SeedContext } from './layers';

/**
 * TEST ONLY. The tables later tasks create, in the shape design.md gives them (sections 4.1, 4.2, 4.5, 4.9, 4.10), so
 * seed.pg.test.ts can prove each extension layer writes valid rows. The seed itself never creates these tables: when
 * a task's real migration lands, its owner enables the layer and runs this test against the real DDL.
 */
export function FUTURE_TABLES_DDL({ app, results }: SeedContext['schemas']): string {
  return `
ALTER TABLE ${app.sql}.product_review ADD COLUMN IF NOT EXISTS ever_approved_at TIMESTAMPTZ;
CREATE TABLE ${results.sql}.publication (
  ean TEXT PRIMARY KEY, run_id TEXT NOT NULL, decision_updated_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ NOT NULL, publish_job_run_id BIGINT);
CREATE TABLE ${app.sql}.team_member (
  email TEXT PRIMARY KEY CHECK (email = lower(email)), roles TEXT[] NOT NULL,
  daily_product_limit INT CHECK (daily_product_limit >= 0), active BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'APP', updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE ${app.sql}.app_limit (
  id SMALLINT PRIMARY KEY CHECK (id = 1), default_daily_product_limit INT, monthly_credit_budget INT,
  alert_percent SMALLINT NOT NULL DEFAULT 80, default_roles TEXT[] NOT NULL DEFAULT '{REVIEWER,REQUESTER}',
  version INT NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE ${app.sql}.work_item (
  id BIGSERIAL PRIMARY KEY, request_id BIGINT NOT NULL REFERENCES ${app.sql}.enrichment_request(id),
  ean TEXT NOT NULL, priority INT NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED','CLAIMED','RUNNING','SUCCEEDED','FAILED','CANCELLED','SKIPPED')),
  stage TEXT NOT NULL DEFAULT 'QUEUED' CHECK (stage IN ('QUEUED','SEARCH','CAPTURE','WRITE','VERIFY','IMAGES','DONE')),
  reserved_credits INT NOT NULL DEFAULT 0, credits_actual NUMERIC(8,2), tokens_in BIGINT, tokens_out BIGINT,
  attempt INT NOT NULL DEFAULT 0, cancel_requested BOOLEAN NOT NULL DEFAULT FALSE, job_run_id BIGINT, run_id TEXT,
  error_code TEXT, error_params JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), started_at TIMESTAMPTZ,
  stage_at TIMESTAMPTZ, finished_at TIMESTAMPTZ);
CREATE UNIQUE INDEX work_item_one_open_per_ean ON ${app.sql}.work_item (ean) WHERE state IN ('QUEUED','CLAIMED','RUNNING');
CREATE TABLE ${results.sql}.product_image (
  ean TEXT, image_id TEXT, origin TEXT CHECK (origin IN ('SCRAPED','UPLOADED')), last_seen_run_id TEXT,
  source_url TEXT, source_host TEXT, page_url TEXT, page_title TEXT, source_tier INT, capture_id TEXT,
  captured_at TIMESTAMPTZ, discovery TEXT, alt TEXT,
  status TEXT CHECK (status IN ('CANDIDATE','FETCH_FAILED','AUTO_REJECTED','SCORED','NORMALIZED','FAILED')),
  error_code TEXT, auto_reject_reason TEXT, duplicate_of TEXT, width INT, height INT, bytes INT, format TEXT,
  sha256 TEXT, dhash BIGINT, metrics JSONB, vision JSONB, verdict TEXT CHECK (verdict IN ('GOOD','CHECK','POOR')),
  verdict_reasons TEXT[], outlier_reason TEXT, proposed_selected BOOLEAN, proposed_position INT, treatments TEXT[],
  original_path TEXT, normalized_path TEXT, preview_path TEXT, thumb_path TEXT, pipeline_version TEXT,
  PRIMARY KEY (ean, image_id));
CREATE TABLE ${results.sql}.product_image_set (
  ean TEXT PRIMARY KEY, run_id TEXT, consistency_score SMALLINT, selected_count INT, outliers JSONB, rules JSONB,
  pipeline_version TEXT, created_at TIMESTAMPTZ);
CREATE TABLE ${results.sql}.product_signal (
  product_id TEXT, ean TEXT, impact_pct SMALLINT, metric TEXT, signal_date DATE);
`;
}
