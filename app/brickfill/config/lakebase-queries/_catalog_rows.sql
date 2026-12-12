-- The rows of a page (CTE page: _catalog_base columns plus k1 to k4) with what only a page needs: its images. The
-- images of a product are the current ones: found by the last run, or uploaded by a person. count is the set proposed
-- for publication; issue_count the ones that need a look (a CHECK verdict, or a POOR one that is proposed); the
-- primary image is the first of the proposed set.
SELECT
  pg.ean,
  pg.product_id,
  pg.display_title,
  pg.brand,
  pg.category,
  pg.subcategory,
  pg.workflow_state,
  pg.state_since,
  pg.reason_code,
  pg.reason_params,
  pg.published_run_id,
  pg.previously_enriched,
  pg.exception_code,
  pg.images_to_check,
  pg.stale_source,
  pg.blockers,
  pg.required_count,
  pg.filled_required_count,
  pg.required_coverage,
  pg.quality_score,
  COALESCE(im.image_count, 0)::int AS image_count,
  COALESCE(im.issue_count, 0)::int AS image_issue_count,
  im.primary_image_id,
  pg.impact_pct,
  pg.impact_metric,
  to_char(pg.signal_date, 'YYYY-MM-DD') AS signal_date,
  pg.updated_at,
  pg.k1,
  pg.k2,
  pg.k3,
  pg.k4
FROM page pg
LEFT JOIN LATERAL (
  SELECT
    COUNT(*) FILTER (WHERE i.proposed_selected)::int AS image_count,
    COUNT(*) FILTER (WHERE i.verdict = 'CHECK' OR (i.proposed_selected AND i.verdict = 'POOR'))::int AS issue_count,
    (ARRAY_AGG(i.image_id ORDER BY i.proposed_position, i.image_id)
       FILTER (WHERE i.proposed_selected AND i.proposed_position IS NOT NULL))[1] AS primary_image_id
  FROM {{results}}.product_image i
  WHERE i.ean = pg.ean AND (i.origin = 'UPLOADED' OR i.last_seen_run_id = pg.result_run_id)
) im ON TRUE
ORDER BY pg.k1, pg.k2, pg.k3, pg.k4
