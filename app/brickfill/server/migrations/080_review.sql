-- 080_review (BE-9, design 4.7): criticality overrides, attribute checks and rule suggestions.

-- A person's override of the default criticality of an attribute in a subcategory (Rules screen). A NULL criticality
-- means "back to the default": the row stays so the revision only ever grows, and a stale save is always detected.
CREATE TABLE IF NOT EXISTS {{app}}.attribute_criticality_override (
  subcategory_id TEXT NOT NULL,
  attribute_id TEXT NOT NULL,
  criticality TEXT CHECK (criticality IS NULL OR criticality IN ('CRITICAL', 'STANDARD', 'EDITORIAL')),
  revision INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subcategory_id, attribute_id)
);

-- What a reviewer decided about the AI value of an attribute on one run. TO_CHECK and VERIFIED_BY_RULE are derived,
-- never stored. event_id is the ATTRIBUTE_CHECKED audit event that wrote the row.
CREATE TABLE IF NOT EXISTS {{app}}.attribute_check (
  product_ean TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attribute_code TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ACCEPTED', 'EDITED', 'CLEARED')),
  by_user TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_id BIGINT,
  PRIMARY KEY (product_ean, run_id, attribute_code)
);

-- A rule a reviewer proposes when rejecting (scope: where it would apply; scope_id: the subcategory, or the category).
-- The rejection's audit event carries rule_id = 'suggestion:<id>', which the monthly reject report joins to know the
-- attribute.
CREATE TABLE IF NOT EXISTS {{app}}.rule_suggestion (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('ATTRIBUTE', 'SUBCATEGORY', 'CATEGORY')),
  scope_id TEXT NOT NULL,
  attribute_id TEXT,
  reason_code TEXT NOT NULL CHECK (reason_code IN (
    'SOURCE_OUTDATED', 'WRONG_VARIANT', 'VALUE_CONTRADICTS_SOURCE', 'OUT_OF_EDITORIAL_STANDARD', 'OTHER')),
  example_eans TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACCEPTED', 'DISMISSED')),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT,
  updated_at TIMESTAMPTZ
);

-- One open suggestion per scope, attribute and reason: a repeat adds its product to the examples instead.
CREATE UNIQUE INDEX IF NOT EXISTS rule_suggestion_open_idx
  ON {{app}}.rule_suggestion (scope, scope_id, COALESCE(attribute_id, ''), reason_code) WHERE status = 'OPEN';

-- The reject report reads the rejection's reason and its suggestion.
CREATE INDEX IF NOT EXISTS audit_event_reason_idx ON {{app}}.audit_event (created_at) WHERE reason_code IS NOT NULL;
