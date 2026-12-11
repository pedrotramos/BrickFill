import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Queryable } from '../../lakebase-lock';
import type { SeedContext } from './layers';

/** scripts/dev-fixtures/sql, relative to app/brickfill (the working directory of `npm run dev` and of vitest). */
export const FIXTURE_SQL_DIR = path.resolve(process.cwd(), '../../scripts/dev-fixtures/sql');

const render = (file: string, context: SeedContext) =>
  readFileSync(path.join(FIXTURE_SQL_DIR, file), 'utf8')
    .replace(/\{\{app\}\}/g, context.schemas.app.sql)
    .replace(/\{\{results\}\}/g, context.schemas.results.sql)
    .replace(/\{\{serving\}\}/g, context.schemas.serving.sql);

/**
 * Creates the three schemas as the deployed system has them. In production the synced products table comes from the
 * Lakebase sync, the results tables from the enrichment job and the app tables from the app's own start-up DDL, which
 * `NODE_ENV=development` skips; so the fixture creates them itself, from SQL kept in step with those owners by
 * baseline-drift.test.ts. BE-2's migration runner replaces app_baseline.sql.
 */
export async function applyBaseline(db: Queryable, context: SeedContext): Promise<void> {
  for (const file of ['serving_baseline.sql', 'results_baseline.sql', 'app_baseline.sql']) {
    await db.query(render(file, context));
  }
}
