-- 032_request_collect_default (BE-7 QA round 2): the images default of the plan a request was confirmed from, next to
-- collect_images (what was chosen). With it the effective image choice of a replay (the explicit value, else this
-- default) can be rebuilt after the plan left memory, so the same key with another choice is refused. Expand only:
-- nullable; rows written before this keep NULL and the earlier comparison.
ALTER TABLE {{app}}.enrichment_request ADD COLUMN IF NOT EXISTS collect_default BOOLEAN;
