-- BrickFill adapter "mock": optional v_product_signals, synthetic and derived from the mock ERP (erp_item) only.
-- Every number is a deterministic function of the item code, so a re-run gives the same ranking. Real adapters read
-- their analytics or sales tables here; the mock has none.
SELECT CAST(i.item_code AS STRING) AS product_id,
       CAST(100 + pmod(hash(i.item_code, 'visits'), 9900) AS BIGINT) AS visits_30d,
       CAST(pmod(hash(i.item_code, 'units'), 400) AS BIGINT) AS units_30d,
       CAST(pmod(hash(i.item_code, 'units'), 400) * (10 + pmod(hash(i.item_code, 'price'), 990)) AS DECIMAL(18,2)) AS revenue_30d,
       CAST(pmod(hash(i.item_code, 'units'), 400) * (10 + pmod(hash(i.item_code, 'price'), 990))
            * (5 + pmod(hash(i.item_code, 'margin'), 30)) / 100 AS DECIMAL(18,2)) AS margin_30d,
       current_date() AS signal_date
FROM {{source}}.erp_item i
