-- BrickFill adapter template: OPTIONAL v_product_signals (contract v2). One row per product with its results of the last
-- 30 days; the review app uses it to order the catalog by impact. Every metric is optional: the app ranks by margin, else
-- revenue, else units, else visits (the first one informed), or by the `impact.metric` setting.
-- No signals? Delete this file: the adapter stays valid and the app simply hides the impact column.
-- Return every column with these exact names (order does not matter; extra columns are dropped).
SELECT
  CAST(NULL AS STRING)        AS product_id,     -- TODO NOT NULL. Same id as v_products.product_id
  CAST(NULL AS BIGINT)        AS visits_30d,     -- optional. Product page views, last 30 days
  CAST(NULL AS BIGINT)        AS units_30d,      -- optional. Units sold, last 30 days
  CAST(NULL AS DECIMAL(18,2)) AS revenue_30d,    -- optional. Revenue, last 30 days
  CAST(NULL AS DECIMAL(18,2)) AS margin_30d,     -- optional. Gross margin, last 30 days
  CAST(NULL AS DATE)          AS signal_date     -- optional. Day the signals were computed
FROM {{source}}.your_sales_table                 -- TODO
