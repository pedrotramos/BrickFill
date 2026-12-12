-- The sort keys of a row, ascending, never NULL (a missing value sorts last): the page is the next rows after the keys
-- of the cursor, so no sort needs an offset. :sort picks the first (and, for impact, the second) key.
CASE :sort::text
  WHEN 'updated' THEN COALESCE(-EXTRACT(EPOCH FROM b.state_since)::float8, 1e18::float8)
  WHEN 'oldest' THEN COALESCE(EXTRACT(EPOCH FROM b.state_since)::float8, 1e18::float8)
  WHEN 'coverage' THEN COALESCE(b.required_coverage, 1e9::float8)
  WHEN 'quality_asc' THEN COALESCE(b.quality_score, 1e9::float8)
  WHEN 'quality_desc' THEN COALESCE(-b.quality_score, 1e9::float8)
  WHEN 'impact' THEN COALESCE(-b.impact_pct::float8, 1e9::float8)
  ELSE 0::float8
END AS k1,
CASE WHEN :sort::text = 'impact' THEN COALESCE(b.required_coverage, 1e9::float8) ELSE 0::float8 END AS k2,
b.display_title AS k3,
b.ean AS k4
