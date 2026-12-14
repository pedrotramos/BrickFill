-- @param q_tokens TEXT[]
-- @param q_digits STRING
-- @param category STRING
-- @param states TEXT[]
-- @param select_cap INT
-- The GTINs a "select all N matching" takes (POST /api/catalog/select-all), in the catalog order, at most :select_cap.
-- A product being enriched is counted but not selectable. One row: the GTINs, how many matched, how many are running.
WITH matched AS (
  SELECT b.ean, b.display_title, b.workflow_state
  FROM ({{catalog_base}}) b
  WHERE {{catalog_filters}}
    AND (CARDINALITY(:states::text[]) = 0 OR b.workflow_state = ANY(:states::text[]))
),
selectable AS (
  SELECT m.ean, ROW_NUMBER() OVER (ORDER BY m.display_title, m.ean) AS n
  FROM matched m
  WHERE m.workflow_state <> 'ENRICHING'
)
SELECT
  COALESCE((SELECT ARRAY_AGG(s.ean ORDER BY s.n) FROM selectable s WHERE s.n <= :select_cap::int), '{}'::text[]) AS eans,
  (SELECT COUNT(*) FROM matched)::int AS matching,
  (SELECT COUNT(*) FROM matched WHERE workflow_state = 'ENRICHING')::int AS open_count
