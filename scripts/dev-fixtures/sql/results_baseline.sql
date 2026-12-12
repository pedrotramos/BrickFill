-- Results schema as the enrichment job's load step creates it (src/brickfill/lakebase_load.py, ddl_statements).
-- Generated once from that function (plus lakebase_load_images.py for the product_image tables and lakebase_load_signals.py for product_signal) and kept in step by app/brickfill/server/dev/seed/baseline-drift.test.ts.
CREATE SCHEMA IF NOT EXISTS {{results}};

CREATE TABLE IF NOT EXISTS {{results}}.product_enrichment (ean TEXT PRIMARY KEY, product_id TEXT, source_title TEXT, source_brand TEXT, department_id TEXT, department TEXT, category_id TEXT, category TEXT, subcategory_id TEXT, subcategory TEXT, run_id TEXT NOT NULL, generated_title TEXT, short_description TEXT, meta_description TEXT, verified_brand TEXT, model TEXT, supplier TEXT, quality_score DOUBLE PRECISION, status TEXT NOT NULL, result_json TEXT, created_at TIMESTAMP, content_language TEXT, content_profile TEXT, settings_hash TEXT, prompt_version TEXT, instructions_version INT, error_count INT NOT NULL DEFAULT 0, warning_count INT NOT NULL DEFAULT 0, required_count INT NOT NULL DEFAULT 0, filled_required_count INT NOT NULL DEFAULT 0, required_coverage DOUBLE PRECISION, loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW());

CREATE INDEX IF NOT EXISTS product_enrichment_status_idx ON {{results}}.product_enrichment (status);

CREATE INDEX IF NOT EXISTS product_enrichment_category_idx ON {{results}}.product_enrichment (category);

CREATE TABLE IF NOT EXISTS {{results}}.product_attribute (run_id TEXT NOT NULL, ean TEXT NOT NULL, row_id INT NOT NULL, attribute_code TEXT NOT NULL, attribute_name TEXT, attribute_value TEXT, required BOOLEAN, applicable BOOLEAN, confidence DOUBLE PRECISION, evidence_urls_json TEXT, observation TEXT, created_at TIMESTAMP, candidate_value TEXT, normalized_value TEXT, mapping_status TEXT, source_fact_names_json TEXT, rejection_reason TEXT, applicability_reason TEXT, rejection_code TEXT, applicability_code TEXT, required_origin TEXT, PRIMARY KEY (ean, run_id, row_id));

CREATE TABLE IF NOT EXISTS {{results}}.product_fact (run_id TEXT NOT NULL, ean TEXT NOT NULL, row_id INT NOT NULL, fact_name TEXT, fact_value TEXT, normalized_value TEXT, confidence DOUBLE PRECISION, evidence_json TEXT, created_at TIMESTAMP, PRIMARY KEY (ean, run_id, row_id));

CREATE TABLE IF NOT EXISTS {{results}}.validation_issue (run_id TEXT NOT NULL, ean TEXT NOT NULL, row_id INT NOT NULL, issue_code TEXT, severity TEXT, field TEXT, message TEXT, created_at TIMESTAMP, params_json TEXT, PRIMARY KEY (ean, run_id, row_id));

CREATE TABLE IF NOT EXISTS {{results}}.attribute_requirement_source (subcategory_id TEXT NOT NULL, attribute_id TEXT NOT NULL, attribute_name TEXT, category_id TEXT, subcategory TEXT, source_required BOOLEAN, required BOOLEAN, sort_order INT, unit TEXT, attribute_role TEXT, synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (subcategory_id, attribute_id));

CREATE TABLE IF NOT EXISTS {{results}}.product_image (ean TEXT NOT NULL, image_id TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('SCRAPED','UPLOADED')), last_seen_run_id TEXT, source_url TEXT, source_host TEXT, page_url TEXT, page_title TEXT, source_tier INT, capture_id TEXT, captured_at TIMESTAMPTZ, discovery TEXT, alt TEXT, status TEXT NOT NULL CHECK (status IN ('CANDIDATE','FETCH_FAILED','AUTO_REJECTED','SCORED','NORMALIZED','FAILED')), error_code TEXT, auto_reject_reason TEXT, duplicate_of TEXT, width INT, height INT, bytes INT, format TEXT, sha256 TEXT, dhash BIGINT, metrics JSONB, vision JSONB, verdict TEXT CHECK (verdict IN ('GOOD','CHECK','POOR')), verdict_reasons TEXT[], outlier_reason TEXT, proposed_selected BOOLEAN, proposed_position INT, treatments TEXT[], original_path TEXT, normalized_path TEXT, preview_path TEXT, thumb_path TEXT, pipeline_version TEXT, PRIMARY KEY (ean, image_id));

CREATE TABLE IF NOT EXISTS {{results}}.product_image_set (ean TEXT PRIMARY KEY, run_id TEXT NOT NULL, consistency_score SMALLINT, selected_count INT, outliers JSONB, rules JSONB, pipeline_version TEXT, created_at TIMESTAMPTZ);

CREATE TABLE IF NOT EXISTS {{results}}.product_signal (product_id TEXT NOT NULL, ean TEXT PRIMARY KEY, impact_pct SMALLINT, metric TEXT, signal_date DATE);
