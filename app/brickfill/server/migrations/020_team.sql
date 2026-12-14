-- 020_team (BE-4, design 4.2): who may do what, and the workspace limits.

CREATE TABLE IF NOT EXISTS {{app}}.team_member (
  email TEXT PRIMARY KEY CHECK (email = lower(email)),
  roles TEXT[] NOT NULL CHECK (roles <@ ARRAY['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN']::text[]),
  daily_product_limit INT CHECK (daily_product_limit >= 0),          -- NULL = the workspace default
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'APP' CHECK (source IN ('APP', 'ENV_SEED')),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row (id = 1), like app_settings.
CREATE TABLE IF NOT EXISTS {{app}}.app_limit (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  default_daily_product_limit INT CHECK (default_daily_product_limit >= 0),   -- NULL = unlimited
  monthly_credit_budget INT CHECK (monthly_credit_budget >= 0),                -- NULL = no budget
  alert_percent SMALLINT NOT NULL DEFAULT 80 CHECK (alert_percent BETWEEN 1 AND 100),
  -- for signed-in users who are not in team_member; ADMIN is never a default
  default_roles TEXT[] NOT NULL DEFAULT '{REVIEWER,REQUESTER}'
    CHECK (default_roles <@ ARRAY['REVIEWER', 'REQUESTER', 'RULES_EDITOR']::text[]),
  version INT NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Team and budget events are not about a product: the event log shows them with no product.
ALTER TABLE {{app}}.audit_event ALTER COLUMN product_ean DROP NOT NULL;
