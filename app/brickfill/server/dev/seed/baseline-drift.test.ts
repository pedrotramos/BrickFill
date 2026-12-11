import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURE_SQL_DIR } from './baseline';

const routesDir = join(__dirname, '../../routes');
const sql = (name: string) => readFileSync(join(FIXTURE_SQL_DIR, name), 'utf8');

/** Until BE-2's runner replaces the skipped DDL in development, the baseline SQL must not drift from the route files. */
describe('fixture baseline SQL stays in step with the code that owns the tables', () => {
  const appBaseline = sql('app_baseline.sql');

  it('creates every table and column the app routes create in the app schema', () => {
    const tables = new Set<string>();
    for (const file of readdirSync(routesDir).filter((name) => name.endsWith('-routes.ts'))) {
      const source = readFileSync(join(routesDir, file), 'utf8');
      for (const match of source.matchAll(/CREATE TABLE IF NOT EXISTS \$\{S\}\.(\w+)/g)) tables.add(match[1]!);
      for (const match of source.matchAll(/ALTER TABLE \$\{S\}\.(\w+) ADD COLUMN IF NOT EXISTS (\w+)/g)) {
        expect(appBaseline, `${match[1]}.${match[2]}`).toMatch(new RegExp(`${match[1]}[\\s\\S]*?\\b${match[2]}\\b`));
      }
    }
    expect(tables.size).toBeGreaterThanOrEqual(10);
    for (const table of tables)
      expect(appBaseline, table).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS \\{\\{app\\}\\}\\.${table}\\b`));
  });

  it('creates the results tables with every column lakebase_load.py declares', () => {
    const python = readFileSync(join(__dirname, '../../../../../src/brickfill/lakebase_load.py'), 'utf8');
    const baseline = sql('results_baseline.sql');
    for (const name of [
      'ENRICHMENT_COLUMNS',
      'ATTRIBUTE_COLUMNS',
      'FACT_COLUMNS',
      'ISSUE_COLUMNS',
      'REQUIREMENT_COLUMNS',
    ]) {
      const block = python.match(new RegExp(`${name}: dict\\[str, str\\] = \\{([\\s\\S]*?)\\n\\}`))?.[1];
      expect(block, name).toBeDefined();
      for (const column of [...block!.matchAll(/^\s+"(\w+)":/gm)].map((match) => match[1]!)) {
        expect(baseline, `${name}.${column}`).toMatch(new RegExp(`\\b${column}\\b`));
      }
    }
  });

  it('creates the synced products table with the columns _products_base.sql reads', () => {
    const base = readFileSync(join(__dirname, '../../../config/lakebase-queries/_products_base.sql'), 'utf8');
    const serving = sql('serving_baseline.sql');
    for (const column of [
      'gtin',
      'product_id',
      'title',
      'brand',
      'department_id',
      'department',
      'category_id',
      'category',
      'subcategory_id',
      'subcategory',
      'is_active',
    ]) {
      expect(base).toContain(column);
      expect(serving).toMatch(new RegExp(`\\b${column}\\b`));
    }
  });
});
