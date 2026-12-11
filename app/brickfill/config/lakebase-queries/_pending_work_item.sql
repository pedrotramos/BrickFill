-- Empty stand-in for {{app}}.work_item (the runs table), used until it exists: no product is being enriched and no
-- run has failed. Only the columns the workflow fragment reads.
SELECT
  NULL::text AS ean,
  NULL::text AS state,
  NULL::text AS error_code,
  NULL::timestamptz AS created_at,
  NULL::timestamptz AS finished_at
WHERE FALSE
