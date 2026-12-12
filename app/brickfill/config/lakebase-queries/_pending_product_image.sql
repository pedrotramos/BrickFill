-- Empty stand-in for {{results}}.product_image (the image candidates the images job loads), used until it exists: no
-- product has an image. Only the columns the catalog reads.
SELECT
  NULL::text AS ean,
  NULL::text AS image_id,
  NULL::text AS origin,
  NULL::text AS last_seen_run_id,
  NULL::text AS status,
  NULL::text AS verdict,
  NULL::boolean AS proposed_selected,
  NULL::int AS proposed_position
WHERE FALSE
