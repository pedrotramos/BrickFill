-- Next product of the review queue after :ean, in the catalog order (title, GTIN), wrapping around: the products a person
-- owes a decision (awaiting review, in review or reopened). The same queue sizes the enrichment batches
-- (lakebase.pending_reviews). No row when the queue is empty.
-- @param ean STRING
-- @param refresh_token STRING
WITH products AS (
  SELECT p.ean, COALESCE(s.generated_title, p.source_title) AS display_title, w.workflow_state
  FROM ({{products_base}}) p
  JOIN ({{workflow}}) w ON w.ean = p.ean
  LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
),
queue AS (
  SELECT ean, display_title
  FROM products
  WHERE workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED')
    AND ean <> :ean::text AND LENGTH(:refresh_token::text) >= 0
),
current AS (SELECT display_title, ean FROM products WHERE ean = :ean::text)
SELECT q.ean, q.display_title, (SELECT COUNT(*) FROM queue)::int AS remaining
FROM queue q
LEFT JOIN current c ON TRUE
ORDER BY (c.ean IS NOT NULL AND (q.display_title, q.ean) > (c.display_title, c.ean)) DESC, q.display_title, q.ean
LIMIT 1
