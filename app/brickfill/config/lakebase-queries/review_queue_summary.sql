-- The review queue for the app shell: how many products are owed a decision (awaiting review, in review or reopened),
-- and the one to resume: the product the person touched last that is still in the queue, else the first in the catalog
-- order (title, GTIN). One row; no `ean` when the queue is empty.
-- @param email STRING
WITH products AS (
  SELECT p.ean, COALESCE(s.generated_title, p.source_title) AS display_title, w.workflow_state
  FROM ({{products_base}}) p
  JOIN ({{workflow}}) w ON w.ean = p.ean
  LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
),
queue AS (
  SELECT ean, display_title, ROW_NUMBER() OVER (ORDER BY display_title, ean)::int AS position
  FROM products
  WHERE workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED')
),
mine AS (
  SELECT product_ean, MAX(id) AS last_id
  FROM {{app}}.audit_event
  WHERE actor = :email::text AND actor_type = 'PERSON'
  GROUP BY product_ean
)
SELECT t.total, r.ean, r.display_title, r.position
FROM (SELECT COUNT(*)::int AS total FROM queue) t
LEFT JOIN (
  SELECT q.ean, q.display_title, q.position
  FROM queue q LEFT JOIN mine m ON m.product_ean = q.ean
  ORDER BY m.last_id DESC NULLS LAST, q.position
  LIMIT 1
) r ON TRUE
