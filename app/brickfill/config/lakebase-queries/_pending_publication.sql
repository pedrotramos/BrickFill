-- Empty stand-in for {{results}}.publication (the publish job's marker), used until the job creates it: nothing has
-- been published yet. Only the columns the workflow fragment reads.
SELECT
  NULL::text AS ean,
  NULL::text AS run_id,
  NULL::timestamptz AS decision_updated_at,
  NULL::timestamptz AS published_at
WHERE FALSE
