-- 050_batch (BE-11, design 4.8): guarded batch approval. A batch is a list of products the server chose (never the
-- client), a seeded stratified sample a person judges, and the one release that approves the rest. The rule that was in
-- force is stored with the batch, so an audit can replay the draw from `seed`.

CREATE TABLE IF NOT EXISTS {{app}}.batch_approval (
  id UUID PRIMARY KEY,
  -- what the batch covers, as the server read it: { "categoryId": "..." }
  category_scope JSONB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- the thresholds in force when the batch was drawn (sample rate, bounds, defects allowed, size cap)
  rule_json JSONB NOT NULL,
  rule_version INT NOT NULL,
  -- the seed of the shuffle; the id of the batch, so the draw reproduces from the audit
  seed TEXT NOT NULL,
  size INT NOT NULL CHECK (size >= 0),
  sample_size INT NOT NULL CHECK (sample_size >= 0),
  -- SAMPLING: judging the sample (or ready, once every verdict is in and the defects are within the limit)
  -- BLOCKED: the defects passed the limit. RELEASED: approved. CANCELLED: given up.
  state TEXT NOT NULL CHECK (state IN ('SAMPLING', 'BLOCKED', 'RELEASED', 'CANCELLED')),
  -- sha-256 of the sorted "ean:run:last event" lines of the products: the release compares it with a fresh one
  eligibility_hash TEXT NOT NULL,
  released_by TEXT,
  released_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS {{app}}.batch_approval_item (
  batch_id UUID NOT NULL REFERENCES {{app}}.batch_approval (id) ON DELETE CASCADE,
  ean TEXT NOT NULL,
  -- the result the product had when the batch was drawn
  run_id TEXT NOT NULL,
  subcategory_id TEXT,
  -- the latest audit event of the product when the batch was drawn (NULL: none)
  based_on_event_id BIGINT,
  is_sample BOOLEAN NOT NULL DEFAULT FALSE,
  sample_verdict TEXT CHECK (sample_verdict IS NULL OR sample_verdict IN ('PASS', 'DEFECT')),
  defect_reason TEXT,
  verdict_by TEXT,
  verdict_at TIMESTAMPTZ,
  -- the product left the batch (no longer eligible when the release recomputed it); it stays in the review queue
  dropped_reason TEXT,
  -- the audit event of the approval this batch wrote for the product
  decided_event_id BIGINT,
  PRIMARY KEY (batch_id, ean)
);

CREATE INDEX IF NOT EXISTS batch_approval_state_idx ON {{app}}.batch_approval (state, created_at DESC);
CREATE INDEX IF NOT EXISTS batch_approval_item_ean_idx ON {{app}}.batch_approval_item (ean);
