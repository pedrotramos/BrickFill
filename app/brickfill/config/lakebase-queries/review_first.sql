-- @param sort STRING
-- @param page_limit INT
-- The products to review first (the Overview card and its Start reviewing): the ones a person owes a decision, by impact
-- when there are signals (sort impact) and by the longest wait otherwise (sort oldest), :page_limit of them. Same rows
-- as the catalog list.
WITH keyed AS (
  SELECT b.*, {{catalog_keys}}
  FROM ({{catalog_base}}) b
  WHERE b.workflow_state IN ('AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED')
),
page AS (
  SELECT k.* FROM keyed k ORDER BY k.k1, k.k2, k.k3, k.k4 LIMIT :page_limit::int
)
{{catalog_rows}}
