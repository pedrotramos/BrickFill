-- 040_events (BE-8, design 4.6): the unified event log and the append-only audit tables.

-- New audit_event columns. Old rows read actor_type PERSON and NULL elsewhere; writers do not change.
ALTER TABLE {{app}}.audit_event
  ADD COLUMN IF NOT EXISTS actor_type TEXT NOT NULL DEFAULT 'PERSON'
    CHECK (actor_type IN ('PERSON', 'AI', 'SYSTEM')),
  ADD COLUMN IF NOT EXISTS object_kind TEXT,
  ADD COLUMN IF NOT EXISTS object_id TEXT,
  ADD COLUMN IF NOT EXISTS reason_code TEXT,
  ADD COLUMN IF NOT EXISTS run_id TEXT,
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS sample_ids TEXT[],
  ADD COLUMN IF NOT EXISTS request_id TEXT;

-- The log reads newest first across products.
CREATE INDEX IF NOT EXISTS audit_event_created_idx ON {{app}}.audit_event (created_at DESC, id DESC);

-- Append-only. Statement-level, so it also fires for statements that touch no row and for TRUNCATE. The app role owns
-- the tables and could drop the trigger: this stops bugs and SQL injection, not a malicious owner (design 4.6).
CREATE OR REPLACE FUNCTION {{app}}.reject_event_change() RETURNS trigger
LANGUAGE plpgsql AS $reject$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$reject$;

DROP TRIGGER IF EXISTS audit_event_append_only ON {{app}}.audit_event;
CREATE TRIGGER audit_event_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON {{app}}.audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION {{app}}.reject_event_change();

DROP TRIGGER IF EXISTS settings_event_append_only ON {{app}}.settings_event;
CREATE TRIGGER settings_event_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON {{app}}.settings_event
  FOR EACH STATEMENT EXECUTE FUNCTION {{app}}.reject_event_change();

-- event_log: one read-side schema over the event sources. Event ids carry the source in their prefix (a: audit_event,
-- s: settings_event, r: enrichment_request, j: run_event), so they never collide. enrichment.run_event is job-owned and
-- arrives with BE-6: its branch is added only when the table exists. A migration that creates it (or changes a
-- source) calls refresh_event_log() again, which re-creates the view with CREATE OR REPLACE VIEW.
CREATE OR REPLACE FUNCTION {{app}}.refresh_event_log() RETURNS void
LANGUAGE plpgsql AS $refresh$
DECLARE
  runs TEXT := '';
BEGIN
  IF to_regclass('{{results}}.run_event') IS NOT NULL THEN
    runs := $runs$
    UNION ALL
    SELECT 'j:' || j.id::text, j.at,
           CASE WHEN j.params->>'actor_type' IN ('AI', 'SYSTEM') THEN j.params->>'actor_type' ELSE 'SYSTEM' END,
           'enrichment-job'::text, j.job_run_id::text, j.kind, 'RUN'::text, j.run_id::text, NULL::text, NULL::text,
           NULL::jsonb, j.params, j.params->>'reason', COALESCE(j.params->>'code', j.kind), j.run_id::text,
           NULL::text, NULL::text[], NULL::text, 'run_event'::text
    FROM {{results}}.run_event j
    $runs$;
  END IF;
  EXECUTE $view$
    CREATE OR REPLACE VIEW {{app}}.event_log AS
    SELECT 'a:' || a.id::text AS event_id,
           a.created_at AS at,
           CASE WHEN a.actor_type = 'PERSON' AND a.actor = 'system' THEN 'SYSTEM' ELSE a.actor_type END AS actor_type,
           a.actor AS actor,
           a.actor_id AS actor_id,
           a.event_type AS action,
           COALESCE(a.object_kind, 'PRODUCT') AS object_kind,
           COALESCE(a.object_id, a.product_ean) AS object_id,
           a.field_key AS field_key,
           a.product_ean AS product_ean,
           to_jsonb(a.before_value) AS before,
           to_jsonb(a.after_value) AS after,
           a.reason AS reason,
           a.reason_code AS reason_code,
           a.run_id AS run_id,
           a.rule_id AS rule_id,
           a.sample_ids AS sample_ids,
           a.request_id AS request_id,
           'audit'::text AS source
    FROM {{app}}.audit_event a
    UNION ALL
    SELECT 's:' || s.id::text, s.created_at,
           CASE WHEN s.actor = 'system' THEN 'SYSTEM' ELSE 'PERSON' END,
           s.actor, s.actor_id, 'SETTING_CHANGED'::text, 'SETTING'::text, s.scope || ':' || s.scope_id, s.field_key,
           NULL::text, s.before_value, s.after_value, s.reason, NULL::text, NULL::text, NULL::text, NULL::text[],
           NULL::text, 'settings'::text
    FROM {{app}}.settings_event s
    UNION ALL
    SELECT 'r:' || r.id::text, r.requested_at, 'PERSON'::text, r.requested_by, r.requested_by_id,
           'ENRICHMENT_REQUESTED'::text, 'ENRICHMENT_REQUEST'::text, r.id::text, NULL::text,
           CASE WHEN cardinality(r.product_eans) = 1 THEN r.product_eans[1] END,
           NULL::jsonb, jsonb_build_object('productEans', to_jsonb(r.product_eans)), NULL::text, 'APP_REQUEST'::text,
           r.run_id::text, NULL::text, NULL::text[], NULL::text, 'enrichment_request'::text
    FROM {{app}}.enrichment_request r
    UNION ALL
    SELECT 'r:' || r.id::text || ':end', r.finished_at, 'SYSTEM'::text, 'enrichment-job'::text, NULL::text,
           'ENRICHMENT_' || r.state, 'ENRICHMENT_REQUEST'::text, r.id::text, NULL::text,
           CASE WHEN cardinality(r.product_eans) = 1 THEN r.product_eans[1] END,
           NULL::jsonb, jsonb_build_object('state', r.state), NULL::text, r.state, r.run_id::text, NULL::text,
           NULL::text[], NULL::text, 'enrichment_request'::text
    FROM {{app}}.enrichment_request r
    WHERE r.finished_at IS NOT NULL
  $view$ || runs;
END
$refresh$;

SELECT {{app}}.refresh_event_log();
