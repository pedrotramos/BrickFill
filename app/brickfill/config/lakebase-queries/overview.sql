-- The numbers of the Overview (GET /api/catalog/overview) in one row: every product in exactly one workflow state (the
-- eight counts add up to product_count), the flags, the failures by code, the coverage of the biggest categories
-- (average of the products enriched) and when the newest result arrived.
WITH b AS MATERIALIZED (
  SELECT x.ean, x.category, x.workflow_state, x.previously_enriched, x.exception_code, x.images_to_check,
         x.stale_source, x.required_coverage, x.updated_at
  FROM ({{catalog_base}}) x
)
SELECT
  COUNT(*)::int AS product_count,
  COUNT(*) FILTER (WHERE workflow_state = 'NOT_ENRICHED')::int AS not_enriched_count,
  COUNT(*) FILTER (WHERE workflow_state = 'ENRICHING')::int AS enriching_count,
  COUNT(*) FILTER (WHERE workflow_state = 'AWAITING_REVIEW')::int AS awaiting_review_count,
  COUNT(*) FILTER (WHERE workflow_state = 'IN_REVIEW')::int AS in_review_count,
  COUNT(*) FILTER (WHERE workflow_state = 'APPROVED')::int AS approved_count,
  COUNT(*) FILTER (WHERE workflow_state = 'PUBLISHED')::int AS published_count,
  COUNT(*) FILTER (WHERE workflow_state = 'REOPENED')::int AS reopened_count,
  COUNT(*) FILTER (WHERE workflow_state = 'REJECTED')::int AS rejected_count,
  COUNT(*) FILTER (WHERE previously_enriched)::int AS previously_enriched_count,
  COUNT(*) FILTER (WHERE exception_code IS NOT NULL)::int AS exception_count,
  COUNT(*) FILTER (WHERE images_to_check)::int AS images_to_check_count,
  COUNT(*) FILTER (WHERE stale_source)::int AS stale_source_count,
  MAX(updated_at) AS last_updated_at,
  (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('code', e.code, 'count', e.n) ORDER BY e.n DESC, e.code), '[]'::jsonb)
    FROM (SELECT exception_code AS code, COUNT(*)::int AS n FROM b WHERE exception_code IS NOT NULL GROUP BY 1) e
  ) AS exceptions,
  (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object('category', c.category, 'products', c.products, 'enriched', c.enriched,
                           'averageCoverage', c.average)
        ORDER BY c.products DESC, c.category
      ),
      '[]'::jsonb
    )
    FROM (
      SELECT COALESCE(category, '') AS category, COUNT(*)::int AS products, COUNT(updated_at)::int AS enriched,
             ROUND(AVG(required_coverage)::numeric, 1)::float8 AS average
      FROM b GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 50
    ) c
  ) AS coverage,
  EXISTS (SELECT 1 FROM {{results}}.product_signal sg WHERE sg.impact_pct IS NOT NULL) AS signals_available
FROM b
