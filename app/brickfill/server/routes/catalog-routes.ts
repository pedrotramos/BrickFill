import { createReviewContext, type AppKitWithLakebase, type ManualEvidenceStore } from './review-common';
import { setupEvidenceRoutes } from './evidence-routes';
import { setupOverrideRoutes } from './override-routes';
import { setupReviewRoutes } from './review-routes';

export { manualEvidenceStore } from './review-common';

/** Tables the app owns, created at startup in the app schema (LAKEBASE_APP_SCHEMA). */
const ddl = (S: string) => [
  `CREATE SCHEMA IF NOT EXISTS ${S}`,
  `CREATE TABLE IF NOT EXISTS ${S}.product_review (
    product_ean TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED')),
    assignee TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS ${S}.attribute_override (
    id BIGSERIAL PRIMARY KEY,
    product_ean TEXT NOT NULL,
    attribute_code TEXT NOT NULL,
    attribute_name TEXT NOT NULL,
    value TEXT NOT NULL,
    reason TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS attribute_override_active_idx
    ON ${S}.attribute_override (product_ean, attribute_code, active, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS ${S}.audit_event (
    id BIGSERIAL PRIMARY KEY,
    product_ean TEXT NOT NULL,
    event_type TEXT NOT NULL,
    field_key TEXT,
    before_value TEXT,
    after_value TEXT,
    reason TEXT,
    actor TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS audit_event_product_idx
    ON ${S}.audit_event (product_ean, created_at DESC)`,
  // Manual evidence: linked to the human edit it supports, or to the AI value when override_id is NULL.
  `CREATE TABLE IF NOT EXISTS ${S}.attribute_evidence (
    id BIGSERIAL PRIMARY KEY,
    product_ean TEXT NOT NULL,
    attribute_code TEXT NOT NULL,
    attribute_name TEXT NOT NULL,
    override_id BIGINT REFERENCES ${S}.attribute_override (id),
    source_url TEXT,
    excerpt TEXT,
    note TEXT,
    screenshot_path TEXT,
    screenshot_sha256 TEXT,
    content_type TEXT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    removed_by TEXT,
    removed_at TIMESTAMPTZ,
    CHECK (screenshot_path IS NOT NULL OR (source_url IS NOT NULL AND excerpt IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS attribute_evidence_active_idx
    ON ${S}.attribute_evidence (product_ean, attribute_code, active)`,
  // Stable identity of the actor (the Databricks user id), next to the e-mail kept in actor.
  `ALTER TABLE ${S}.audit_event ADD COLUMN IF NOT EXISTS actor_id TEXT`,
  // At most one active edit per product and attribute. Duplicates left by concurrent edits before this rule are
  // resolved first: the most recent edit stays active and the others are deactivated, with an audit event.
  `WITH ranked AS (
     SELECT id, ROW_NUMBER() OVER (
       PARTITION BY product_ean, attribute_code ORDER BY created_at DESC, id DESC
     ) AS position
     FROM ${S}.attribute_override WHERE active = TRUE
   ), superseded AS (
     UPDATE ${S}.attribute_override o SET active = FALSE
     FROM ranked r WHERE o.id = r.id AND r.position > 1
     RETURNING o.product_ean, o.attribute_code, o.value
   )
   INSERT INTO ${S}.audit_event
     (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
   SELECT product_ean, 'ATTRIBUTE_OVERRIDE_SUPERSEDED', 'attribute.' || attribute_code, value, NULL,
          'Concurrent edit deactivated: the most recent edit wins.', 'system', 'system'
   FROM superseded`,
  `CREATE UNIQUE INDEX IF NOT EXISTS attribute_override_one_active_idx
    ON ${S}.attribute_override (product_ean, attribute_code) WHERE active`,
  // The enrichment run a decision was made on, and the run of the AI value a manual evidence supports (NULL on an
  // edit's evidence and on rows saved before this column): a new run needs a new decision and new evidence.
  `ALTER TABLE ${S}.product_review ADD COLUMN IF NOT EXISTS run_id TEXT`,
  `ALTER TABLE ${S}.attribute_evidence ADD COLUMN IF NOT EXISTS run_id TEXT`,
];

/** The review domain: the review state and decision, the human edits and the manual evidence of a product. */
export async function setupCatalogRoutes(appkit: AppKitWithLakebase, manualEvidence: ManualEvidenceStore) {
  const context = createReviewContext(appkit, manualEvidence);
  const { S } = context;
  if (process.env.NODE_ENV !== 'development') {
    for (const statement of ddl(S)) {
      await appkit.lakebase.query(statement);
    }
  }
  setupReviewRoutes(context);
  setupOverrideRoutes(context);
  setupEvidenceRoutes(context);
}
