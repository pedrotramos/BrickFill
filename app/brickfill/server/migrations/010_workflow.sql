-- Workflow state (design 4.1). Additive and idempotent; rolling back means deploying the previous version, which
-- ignores everything added here.

-- ever_approved_at tells REOPENED from IN_REVIEW: set when a decision becomes APPROVED, never cleared by a reopen or a
-- rejection. The other columns are written by the review routes that follow (reject reasons, batch approval).
ALTER TABLE {{app}}.product_review
  ADD COLUMN IF NOT EXISTS ever_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reason_code TEXT,
  ADD COLUMN IF NOT EXISTS reason_note TEXT,
  ADD COLUMN IF NOT EXISTS decided_via TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS batch_id UUID;

-- Rows that exist today. An approval counts from the time it was saved; a product that was approved and then edited
-- is IN_REVIEW with a REVIEW_REOPENED event, which dates the approval no later than that event.
UPDATE {{app}}.product_review
SET ever_approved_at = updated_at
WHERE status = 'APPROVED' AND ever_approved_at IS NULL;

UPDATE {{app}}.product_review r
SET ever_approved_at = reopened.first_at
FROM (
  SELECT product_ean, MIN(created_at) AS first_at
  FROM {{app}}.audit_event
  WHERE event_type = 'REVIEW_REOPENED'
  GROUP BY product_ean
) reopened
WHERE r.product_ean = reopened.product_ean AND r.status = 'IN_REVIEW' AND r.ever_approved_at IS NULL;

-- Whoever writes the decision (this version, the routes of the next one, a script) stamps the first approval: the
-- previous version of the app keeps working after the upgrade and a rollback loses nothing.
CREATE OR REPLACE FUNCTION {{app}}.stamp_ever_approved() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'APPROVED') THEN
    NEW.ever_approved_at := COALESCE(
      NEW.ever_approved_at,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.ever_approved_at END,
      NEW.updated_at
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS product_review_ever_approved ON {{app}}.product_review;
CREATE TRIGGER product_review_ever_approved
  BEFORE INSERT OR UPDATE ON {{app}}.product_review
  FOR EACH ROW EXECUTE FUNCTION {{app}}.stamp_ever_approved();

-- The state fragment looks for a product's reviewer actions since its latest result.
CREATE INDEX IF NOT EXISTS audit_event_product_id_idx ON {{app}}.audit_event (product_ean, id DESC);
CREATE INDEX IF NOT EXISTS audit_event_product_type_idx ON {{app}}.audit_event (product_ean, event_type, created_at);
