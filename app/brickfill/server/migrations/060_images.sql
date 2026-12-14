-- 060_images (IMG-5, design 4.10): what the app owns about the images of a product. The pictures themselves, their
-- measurements and the agent's proposal live in `enrichment.product_image` (written by the images job, never by the app).

-- A person's decision about one image, keyed by the content hash (image_id) so a re-enrichment that finds the same photo
-- keeps the reviewer's reject reason, order and rights. No row means "the proposal stands". position 1 is the cover; the
-- app writes the positions of the selected images as 1..n (never a separate cover flag).
CREATE TABLE IF NOT EXISTS {{app}}.image_decision (
  product_ean TEXT NOT NULL,
  image_id TEXT NOT NULL,
  selected BOOLEAN NOT NULL,
  -- FALSE: the row only carries rights (a rights change on an image the agent rejected); selection and rejection still
  -- come from the agent's proposal until a person decides (select, reject or restore), which sets it TRUE.
  decided BOOLEAN NOT NULL DEFAULT TRUE,
  position INT CHECK (position IS NULL OR position >= 1),
  reject_reason TEXT CHECK (reject_reason IS NULL OR reject_reason IN (
    'WATERMARK', 'LOW_RESOLUTION', 'WRONG_PRODUCT', 'POOR_BACKGROUND_OR_CROP', 'DUPLICATE', 'OTHER')),
  reject_note TEXT,
  restored_reason TEXT,
  rights_state TEXT NOT NULL DEFAULT 'NOT_CHECKED' CHECK (rights_state IN ('NOT_CHECKED', 'CLEARED', 'FLAGGED')),
  rights_by TEXT,
  rights_at TIMESTAMPTZ,
  rights_note TEXT,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_ean, image_id)
);

-- The reviewer confirmed the set for one enrichment run (a later run makes the product "unconfirmed" again).
-- event_id is the IMAGE_SET_SAVED audit event that wrote it.
CREATE TABLE IF NOT EXISTS {{app}}.image_set_confirmation (
  product_ean TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL,
  event_id BIGINT NOT NULL
);

-- A picture a person uploaded. The app stores the original on the manual Volume and queues the images job; only the app
-- writes `state` (the job never writes app tables): DONE when the job's row exists, FAILED when its run ended without one.
CREATE TABLE IF NOT EXISTS {{app}}.image_upload (
  product_ean TEXT NOT NULL,
  image_id TEXT NOT NULL,
  original_path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED')),
  job_run_id BIGINT,
  PRIMARY KEY (product_ean, image_id)
);

CREATE INDEX IF NOT EXISTS image_upload_open_idx ON {{app}}.image_upload (product_ean) WHERE state IN ('PENDING', 'PROCESSING');
