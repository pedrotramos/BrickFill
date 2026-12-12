-- @param category STRING
-- @param ean STRING
-- @param scan_limit INT
-- The products a guarded batch approval may take (design 4.8), before the per-product checks that need the attribute
-- facts (evidence, criticality, images: server/batch/eligibility.ts). One row per product that has a result, in the
-- category :category (every category when it is NULL) and for the GTIN :ean (every product when it is NULL):
-- the workflow state (only AWAITING_REVIEW is untouched since the result: no reviewer action, no earlier approval),
-- the exception of the last run, how many validation issues of severity ERROR or WARNING the current result has, and
-- the latest audit event of the product (what the batch is based on). Products that may qualify come first, so a
-- scan limit never cuts one of them off in favour of a product that cannot.
SELECT
  p.ean,
  p.subcategory_id,
  COALESCE(s.generated_title, p.source_title) AS display_title,
  w.workflow_state,
  w.run_id,
  w.exception_code,
  (
    SELECT COUNT(*)::int FROM {{results}}.validation_issue i
    WHERE i.ean = p.ean AND i.run_id = w.run_id AND i.severity IN ('ERROR', 'WARNING')
  ) AS issue_count,
  (SELECT MAX(e.id)::text FROM {{app}}.audit_event e WHERE e.product_ean = p.ean) AS last_event_id
FROM ({{products_base}}) p
JOIN ({{workflow}}) w ON w.ean = p.ean
LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
WHERE w.run_id IS NOT NULL
  AND (:category::text IS NULL OR p.category_id = :category::text)
  AND (:ean::text IS NULL OR p.ean = :ean::text)
ORDER BY (w.workflow_state = 'AWAITING_REVIEW' AND w.exception_code IS NULL) DESC, p.ean
LIMIT :scan_limit::int
