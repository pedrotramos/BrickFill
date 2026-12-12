import type { SeedContext } from './layers';

/**
 * TEST ONLY. The tables later tasks create (team_member and app_limit left when BE-4 shipped 020_team.sql, work_item when BE-6 shipped 030_runs.sql), in the
 * shape design.md gives them (sections 4.1, 4.9, 4.10), so
 * seed.pg.test.ts can prove each extension layer writes valid rows. The seed itself never creates these tables: when
 * a task's real migration lands, its owner enables the layer and runs this test against the real DDL. The runs layer
 * is enabled: `work_item` comes from migration 030_runs (BE-6), which the test applies before this DDL. The images layer
 * is enabled too: `product_image` and `product_image_set` are created by the load step (lakebase_load_images.py), whose
 * DDL the fixture baseline (scripts/dev-fixtures/sql/results_baseline.sql) carries.
 */
export function FUTURE_TABLES_DDL({ app, results }: SeedContext['schemas']): string {
  return `
ALTER TABLE ${app.sql}.product_review ADD COLUMN IF NOT EXISTS ever_approved_at TIMESTAMPTZ;
CREATE TABLE ${results.sql}.publication (
  ean TEXT PRIMARY KEY, run_id TEXT NOT NULL, decision_updated_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ NOT NULL, publish_job_run_id BIGINT);
CREATE TABLE ${results.sql}.product_signal (
  product_id TEXT, ean TEXT, impact_pct SMALLINT, metric TEXT, signal_date DATE);
`;
}
