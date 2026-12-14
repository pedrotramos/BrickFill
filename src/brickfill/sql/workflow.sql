-- The workflow state of every product: ONE derivation, read by the app (product list, review queue, overview, detail),
-- by the jobs (capacity, publication) and by the tests. Design 4.1.
--
-- Source of truth. scripts/export_workflow_sql.py writes the copy the app reads
-- (app/brickfill/config/lakebase-queries/_workflow.sql); a test fails while that copy is stale.
--
-- Event sets, defined here once and exported with the fragment (an event type the app writes that is in none of the
-- sets fails the build: server/workflow.test.ts).
--   REOPEN       the publishable content changed: the write also reopens an approval (reopenApproval).
--   ACTION       REOPEN plus ACTION_EXTRA: a reviewer acted on the result, so AWAITING_REVIEW becomes IN_REVIEW.
--   NEUTRAL      written to the trail, never changes the state.
-- @events REOPEN ATTRIBUTE_OVERRIDE_SET, ATTRIBUTE_OVERRIDDEN, ATTRIBUTE_OVERRIDE_REMOVED, EVIDENCE_ADDED, EVIDENCE_REMOVED, IMAGE_SET_SAVED, IMAGE_REJECTED, IMAGE_RESTORED, IMAGE_UPLOADED, IMAGE_RIGHTS_CHANGED
-- @events ACTION_EXTRA ATTRIBUTE_CHECKED, REVIEW_STATUS_IN_REVIEW
-- @events NEUTRAL ENRICHMENT_REQUESTED, REVIEW_REOPENED, REVIEW_UPDATED, ATTRIBUTE_OVERRIDE_SUPERSEDED, TEAM_MEMBER_CHANGED, TEAM_LIMITS_CHANGED, BUDGET_ALERT, RULE_SUGGESTED, CRITICALITY_OVERRIDE_SET, RUN_CANCEL_REQUESTED
--
-- Placeholders. products_base, app and results as in every query; work_item and publication are tables that later
-- changes create (runs, publication marker): the app fills them with the table, or with an empty stand-in
-- (_pending_work_item.sql, _pending_publication.sql) until it exists.
--
-- First match wins (rule number of the design):
--   1 an open work item exists                          ENRICHING
--   2 no result                                         NOT_ENRICHED
--   3 the decision applies and is REJECTED              REJECTED
--   4 the decision applies, APPROVED, and published     PUBLISHED
--   5 the decision applies and is APPROVED              APPROVED
--   6 the product was approved once                     REOPENED
--   7 a reviewer acted since the result, or the decision applies and is IN_REVIEW   IN_REVIEW
--   8 otherwise                                         AWAITING_REVIEW
-- derived is MATERIALIZED so the state is computed once per product, not once per column that reads it.
-- A decision applies to the result it was made on: the same run, or (rows saved before the app recorded the run)
-- not older than the result.
WITH facts AS (
  SELECT
    p.ean,
    s.run_id AS result_run_id,
    s.created_at AT TIME ZONE 'UTC' AS result_at,
    r.status AS decision_status,
    r.updated_at AS decision_at,
    COALESCE(
      r.product_ean IS NOT NULL AND s.run_id IS NOT NULL
        AND (r.run_id = s.run_id OR (r.run_id IS NULL AND r.updated_at >= s.created_at AT TIME ZONE 'UTC')),
      FALSE
    ) AS applies,
    (r.ever_approved_at IS NOT NULL OR pb.ean IS NOT NULL) AS had_approval,
    pb.run_id AS published_run_id,
    pb.decision_updated_at AS published_decision_at,
    pb.published_at,
    o.created_at AS open_at,
    f.state AS last_finished_state,
    f.error_code AS last_error_code,
    f.finished_at AS last_finished_at
  FROM ({{products_base}}) p
  LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
  LEFT JOIN {{app}}.product_review r ON r.product_ean = p.ean
  LEFT JOIN {{publication}} pb ON pb.ean = p.ean
  LEFT JOIN (
    SELECT w.ean, MAX(w.created_at) AS created_at
    FROM {{work_item}} w
    WHERE w.state IN ('QUEUED', 'CLAIMED', 'RUNNING')
    GROUP BY w.ean
  ) o ON o.ean = p.ean
  LEFT JOIN (
    SELECT DISTINCT ON (w.ean) w.ean, w.state, w.error_code, w.finished_at
    FROM {{work_item}} w
    WHERE w.state IN ('SUCCEEDED', 'FAILED')
    ORDER BY w.ean, w.finished_at DESC NULLS LAST, w.created_at DESC
  ) f ON f.ean = p.ean
),
derived AS MATERIALIZED (
  SELECT
    facts.*,
    CASE
      WHEN open_at IS NOT NULL THEN 'ENRICHING'
      WHEN result_run_id IS NULL THEN 'NOT_ENRICHED'
      WHEN applies AND decision_status = 'REJECTED' THEN 'REJECTED'
      WHEN applies AND decision_status = 'APPROVED'
        AND published_run_id = result_run_id AND published_decision_at = decision_at THEN 'PUBLISHED'
      WHEN applies AND decision_status = 'APPROVED' THEN 'APPROVED'
      WHEN had_approval THEN 'REOPENED'
      WHEN (applies AND decision_status = 'IN_REVIEW') OR EXISTS (
        SELECT 1 FROM {{app}}.audit_event e
        WHERE e.product_ean = facts.ean AND e.event_type IN ({{action_events}}) AND e.created_at >= facts.result_at
      ) THEN 'IN_REVIEW'
      ELSE 'AWAITING_REVIEW'
    END AS workflow_state
  FROM facts
)
SELECT
  d.ean,
  d.workflow_state,
  -- the time of the fact that put the product in this state
  CASE d.workflow_state
    WHEN 'ENRICHING' THEN d.open_at
    WHEN 'NOT_ENRICHED' THEN NULL
    WHEN 'AWAITING_REVIEW' THEN d.result_at
    WHEN 'IN_REVIEW' THEN
      CASE WHEN d.applies AND d.decision_status = 'IN_REVIEW' THEN d.decision_at ELSE (
        SELECT MIN(e.created_at) FROM {{app}}.audit_event e
        WHERE e.product_ean = d.ean AND e.event_type IN ({{action_events}}) AND e.created_at >= d.result_at
      ) END
    WHEN 'PUBLISHED' THEN d.published_at
    WHEN 'REOPENED' THEN CASE WHEN d.applies THEN d.decision_at ELSE d.result_at END
    ELSE d.decision_at
  END AS state_since,
  CASE WHEN d.workflow_state = 'REOPENED' THEN CASE WHEN d.applies THEN 'CONTENT_CHANGED' ELSE 'RE_ENRICHED' END END AS reason_code,
  CASE WHEN d.workflow_state = 'REOPENED'
    THEN jsonb_build_object('at', CASE WHEN d.applies THEN d.decision_at ELSE d.result_at END)
    ELSE '{}'::jsonb
  END AS reason_params,
  d.result_run_id AS run_id,
  d.published_run_id,
  (d.result_run_id IS NOT NULL OR d.last_finished_state IS NOT NULL) AS previously_enriched,
  CASE WHEN d.last_finished_state = 'FAILED' AND (d.result_at IS NULL OR d.last_finished_at > d.result_at)
    THEN COALESCE(d.last_error_code, 'UNKNOWN')
  END AS exception_code,
  -- placeholders for the changes that fill them: images (image set checks), the review blockers, stale source data
  FALSE AS images_to_check,
  FALSE AS stale_source,
  '[]'::jsonb AS blockers
FROM derived d
