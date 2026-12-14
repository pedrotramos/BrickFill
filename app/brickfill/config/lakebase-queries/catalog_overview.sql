-- @param refresh_token STRING
SELECT
  COUNT(*)::int AS product_count,
  COALESCE(SUM(CASE WHEN s.status = 'ENRICHED' THEN 1 ELSE 0 END), 0)::int AS enriched_count,
  COALESCE(SUM(CASE WHEN s.status = 'REVIEW_REQUIRED' THEN 1 ELSE 0 END), 0)::int AS review_count,
  COALESCE(SUM(CASE WHEN COALESCE(s.status, 'PENDING') = 'PENDING' THEN 1 ELSE 0 END), 0)::int AS pending_count,
  COUNT(s.ean)::int AS scored_count,
  -- Averages over the enriched products only (AVG skips NULL); NULL until the first one is enriched.
  ROUND((AVG(s.quality_score) * 100)::numeric, 1)::float8 AS average_quality,
  ROUND((AVG(s.required_coverage) * 100)::numeric, 1)::float8 AS average_coverage,
  MAX(s.created_at) AS last_updated_at,
  -- every product is in exactly one workflow state: these eight add up to product_count
  COUNT(*) FILTER (WHERE w.workflow_state = 'NOT_ENRICHED')::int AS not_enriched_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'ENRICHING')::int AS enriching_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'AWAITING_REVIEW')::int AS awaiting_review_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'IN_REVIEW')::int AS in_review_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'APPROVED')::int AS approved_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'PUBLISHED')::int AS published_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'REOPENED')::int AS reopened_count,
  COUNT(*) FILTER (WHERE w.workflow_state = 'REJECTED')::int AS rejected_count
FROM ({{products_base}}) p
JOIN ({{workflow}}) w ON w.ean = p.ean
LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
WHERE LENGTH(:refresh_token::text) >= 0
