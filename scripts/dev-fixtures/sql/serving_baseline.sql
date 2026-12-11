-- The synced products table as the Lakebase sync of v_products creates it (resources/lakebase_sync.yml): only the
-- columns the app's catalog queries read (config/lakebase-queries/_products_base.sql).
CREATE SCHEMA IF NOT EXISTS {{serving}};

CREATE TABLE IF NOT EXISTS {{serving}}.products (
  gtin TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  title TEXT,
  brand TEXT,
  department_id TEXT,
  department TEXT,
  category_id TEXT,
  category TEXT,
  subcategory_id TEXT,
  subcategory TEXT,
  is_active BOOLEAN
);
