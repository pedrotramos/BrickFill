-- @param q_tokens TEXT[]
-- @param q_digits STRING
-- @param category STRING
-- The count of every workflow state inside the search and category filters, but not the tab: the tabs show how many
-- products each one would list. signals_available says whether any product has an impact signal.
SELECT
  COUNT(*) FILTER (WHERE b.workflow_state = 'NOT_ENRICHED')::int AS not_enriched,
  COUNT(*) FILTER (WHERE b.workflow_state = 'ENRICHING')::int AS enriching,
  COUNT(*) FILTER (WHERE b.workflow_state = 'AWAITING_REVIEW')::int AS awaiting_review,
  COUNT(*) FILTER (WHERE b.workflow_state = 'IN_REVIEW')::int AS in_review,
  COUNT(*) FILTER (WHERE b.workflow_state = 'APPROVED')::int AS approved,
  COUNT(*) FILTER (WHERE b.workflow_state = 'PUBLISHED')::int AS published,
  COUNT(*) FILTER (WHERE b.workflow_state = 'REOPENED')::int AS reopened,
  COUNT(*) FILTER (WHERE b.workflow_state = 'REJECTED')::int AS rejected,
  EXISTS (SELECT 1 FROM {{results}}.product_signal sg WHERE sg.impact_pct IS NOT NULL) AS signals_available
FROM ({{catalog_base}}) b
WHERE {{catalog_filters}}
