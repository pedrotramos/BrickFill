-- Empty stand-in for {{results}}.product_signal (the impact signals loaded from contract v2), used until it exists: no
-- product has a signal. Only the columns the catalog reads.
SELECT
  NULL::text AS product_id,
  NULL::text AS ean,
  NULL::smallint AS impact_pct,
  NULL::text AS metric,
  NULL::date AS signal_date
WHERE FALSE
