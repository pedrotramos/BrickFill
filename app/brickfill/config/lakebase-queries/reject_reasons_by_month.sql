-- Why products were rejected, by month, category, attribute and reason: the monthly report of the rejections (design
-- 4.7). The attribute is known when the reviewer offered a rule for it (rule_suggestion); NULL otherwise. The last
-- :months months, this one included.
-- @param months STRING
SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') AS month,
       s.category AS category,
       g.attribute_id AS attribute,
       a.reason_code AS reason,
       COUNT(*)::int AS count
FROM {{app}}.audit_event a
LEFT JOIN {{results}}.product_enrichment s ON s.ean = a.product_ean
LEFT JOIN {{app}}.rule_suggestion g ON a.rule_id = 'suggestion:' || g.id::text
WHERE a.event_type = 'REVIEW_UPDATED' AND a.after_value = 'REJECTED' AND a.reason_code IS NOT NULL
  AND a.created_at >= date_trunc('month', NOW()) - ((GREATEST(:months::int, 1) - 1) * INTERVAL '1 month')
GROUP BY 1, 2, 3, 4
ORDER BY 1 DESC, 2, 3, 4
