-- @param q_tokens TEXT[]
-- @param q_digits STRING
-- @param category STRING
-- @param states TEXT[]
-- @param sort STRING
-- @param cursor_set BOOLEAN
-- @param c1 DOUBLE
-- @param c2 DOUBLE
-- @param c3 STRING
-- @param c4 STRING
-- @param page_limit INT
-- One page of the catalog (GET /api/catalog/products), keyset-paged: it asks for the rows after the keys of the cursor.
-- :states is the tab (no state = every product).
WITH keyed AS (
  SELECT b.*, {{catalog_keys}}
  FROM ({{catalog_base}}) b
  WHERE {{catalog_filters}}
    AND (CARDINALITY(:states::text[]) = 0 OR b.workflow_state = ANY(:states::text[]))
),
page AS (
  SELECT k.*
  FROM keyed k
  WHERE :cursor_set::boolean IS NOT TRUE OR (k.k1, k.k2, k.k3, k.k4) > (:c1::float8, :c2::float8, :c3::text, :c4::text)
  ORDER BY k.k1, k.k2, k.k3, k.k4
  LIMIT :page_limit::int
)
{{catalog_rows}}
