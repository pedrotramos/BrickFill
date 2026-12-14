-- @param search STRING
-- @param status STRING
-- @param review STRING
-- @param category STRING
-- @param issue STRING
-- @param sort STRING
-- @param page_size STRING
-- @param page_offset STRING
-- @param refresh_token STRING
-- Two steps so the 100,000-product catalog stays fast: the first filters, counts and picks the page over narrow rows
-- (only what filtering and ordering read), the second reads the display columns of the page's products alone.
WITH listed AS (
  SELECT
    p.ean,
    COALESCE(s.generated_title, p.source_title) AS display_title,
    s.quality_score,
    -- The review queue first: the products a person owes a decision (as next_in_queue).
    CASE
      WHEN w.workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED') THEN 1
      WHEN COALESCE(s.status, 'PENDING') = 'PENDING' THEN 2
      ELSE 3
    END AS queue_rank,
    w.workflow_state,
    w.state_since,
    w.reason_code,
    w.reason_params,
    w.published_run_id,
    w.previously_enriched,
    w.exception_code,
    w.images_to_check,
    w.stale_source,
    w.blockers
  FROM ({{products_base}}) p
  JOIN ({{workflow}}) w ON w.ean = p.ean
  LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
WHERE (
  :search::text = '' OR
  LOWER(CONCAT_WS(' ', p.ean, p.product_id, p.source_title, p.source_brand, s.generated_title, s.verified_brand,
                  p.category, p.subcategory))
    LIKE CONCAT('%', LOWER(:search::text), '%')
)
AND (:status::text = '' OR COALESCE(s.status, 'PENDING') = :status::text)
-- Review filter. The values of the old screens keep their meaning for one more release: ENRICHED = enriched at least
-- once (approved products stay here), AWAITING = a person owes a decision (awaiting, in review or reopened),
-- APPROVED = approved or published. The workflow states themselves (NOT_ENRICHED, ENRICHING, AWAITING_REVIEW,
-- IN_REVIEW, PUBLISHED, REOPENED, REJECTED) filter by exactly that state. Anything else lists nothing.
AND (
  :review::text = ''
  OR (:review::text = 'ENRICHED' AND w.run_id IS NOT NULL)
  OR (:review::text = 'AWAITING' AND w.workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED'))
  OR (:review::text = 'APPROVED' AND w.workflow_state IN ('APPROVED', 'PUBLISHED'))
  OR (
    :review::text IN ('NOT_ENRICHED', 'ENRICHING', 'AWAITING_REVIEW', 'IN_REVIEW', 'PUBLISHED', 'REOPENED', 'REJECTED')
    AND w.workflow_state = :review::text
  )
)
AND (:category::text = '' OR p.category = :category::text)
AND (
  :issue::text = '' OR EXISTS (
    SELECT 1 FROM {{results}}.validation_issue i
    WHERE i.ean = p.ean AND i.run_id = s.run_id AND i.issue_code = :issue::text
  )
)
AND LENGTH(:refresh_token::text) >= 0
),
page AS (
  SELECT l.*, COUNT(*) OVER ()::int AS total_count
  FROM listed l
  ORDER BY
    CASE WHEN :sort::text = 'quality_asc' THEN l.quality_score END ASC NULLS LAST,
    CASE WHEN :sort::text = 'quality_desc' THEN l.quality_score END DESC NULLS LAST,
    l.queue_rank,
    l.display_title,
    l.ean
  LIMIT :page_size::int OFFSET :page_offset::int
)
SELECT
  pg.ean,
  p.product_id,
  pg.display_title,
  COALESCE(s.verified_brand, p.source_brand, '') AS brand,
  p.category,
  p.subcategory,
  COALESCE(s.status, 'PENDING') AS status,
  -- the decision the old screens read, derived from the workflow state (APPROVED covers PUBLISHED, IN_REVIEW covers REOPENED)
  CASE pg.workflow_state
    WHEN 'REJECTED' THEN 'REJECTED'
    WHEN 'APPROVED' THEN 'APPROVED'
    WHEN 'PUBLISHED' THEN 'APPROVED'
    WHEN 'IN_REVIEW' THEN 'IN_REVIEW'
    WHEN 'REOPENED' THEN 'IN_REVIEW'
  END AS review_status,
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
  ROUND((COALESCE(s.quality_score, 0) * 100)::numeric, 1)::float8 AS quality_score,
  ROUND((COALESCE(s.required_coverage, 0) * 100)::numeric, 1)::float8 AS required_coverage,
  COALESCE(s.error_count, 0)::int AS error_count,
  COALESCE(s.warning_count, 0)::int AS warning_count,
  s.created_at,
  pg.total_count
FROM page pg
JOIN ({{products_base}}) p ON p.ean = pg.ean
LEFT JOIN {{results}}.product_enrichment s ON s.ean = pg.ean
ORDER BY
  CASE WHEN :sort::text = 'quality_asc' THEN pg.quality_score END ASC NULLS LAST,
  CASE WHEN :sort::text = 'quality_desc' THEN pg.quality_score END DESC NULLS LAST,
  pg.queue_rank,
  pg.display_title,
  pg.ean
