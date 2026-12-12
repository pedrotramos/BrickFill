-- One row per active product with everything the catalog filters, orders and shows, except the images (read for a page
-- only, see _catalog_rows.sql). The workflow state comes from the one fragment. Amounts that read as percentages
-- (coverage, quality) are 0 to 100 as in the older product list; NULL means never measured.
-- The impact signal is the latest one of the product. hay is what a search looks in: lower case, accents folded
-- (the same letters server/routes/catalog-list-routes.ts folds in the search words).
SELECT
  p.ean,
  p.product_id,
  p.category_id,
  p.category,
  p.subcategory,
  COALESCE(s.generated_title, p.source_title) AS display_title,
  COALESCE(s.verified_brand, p.source_brand, '') AS brand,
  w.workflow_state,
  w.state_since,
  w.reason_code,
  w.reason_params,
  w.run_id AS result_run_id,
  w.published_run_id,
  w.previously_enriched,
  w.exception_code,
  w.images_to_check,
  w.stale_source,
  w.blockers,
  s.required_count,
  s.filled_required_count,
  ROUND((s.required_coverage * 100)::numeric, 1)::float8 AS required_coverage,
  ROUND((s.quality_score * 100)::numeric, 1)::float8 AS quality_score,
  s.created_at AT TIME ZONE 'UTC' AS updated_at,
  sg.impact_pct,
  sg.metric AS impact_metric,
  sg.signal_date,
  translate(
    lower(concat_ws(' ', p.ean, p.product_id, p.source_title, p.source_brand, s.generated_title, s.verified_brand,
                    p.category, p.subcategory)),
    'áàâãäåçéèêëíìîïñóòôõöúùûüýÿ', 'aaaaaaceeeeiiiinooooouuuuyy'
  ) AS hay
FROM ({{products_base}}) p
JOIN ({{workflow}}) w ON w.ean = p.ean
LEFT JOIN {{results}}.product_enrichment s ON s.ean = p.ean
LEFT JOIN (
  SELECT DISTINCT ON (g.ean) g.ean, g.impact_pct, g.metric, g.signal_date
  FROM {{results}}.product_signal g
  ORDER BY g.ean, g.signal_date DESC NULLS LAST
) sg ON sg.ean = p.ean
