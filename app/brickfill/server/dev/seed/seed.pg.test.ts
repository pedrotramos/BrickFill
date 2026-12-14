import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../../app-config';
import { runMigrations } from '../../db/migrate';
import { loadLakebaseQueries } from '../../lakebase-queries';
import { buildCoreDataset } from './dataset';
import { seedFixture } from './index';
import type { SeedContext } from './layers';
import { FUTURE_TABLES_DDL } from './test-future-ddl';

/**
 * Runs against a real Postgres when BRICKFILL_TEST_PG=1, connecting with BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/
 * _PASSWORD (a throwaway database: the CI service). Skipped without the flag.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const connection = {
  host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
  port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
  database: process.env.BRICKFILL_TEST_PG_DATABASE,
  user: process.env.BRICKFILL_TEST_PG_USER,
  password: process.env.BRICKFILL_TEST_PG_PASSWORD,
};
const core = buildCoreDataset();

describe.skipIf(!enabled)('fixture seed on Postgres', () => {
  const tag = `bft_${randomBytes(4).toString('hex')}`;
  const schemas: SeedContext['schemas'] = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  let pool: pg.Pool;
  const count = async (table: string) =>
    Number((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
  const run = (profile: 'full' | 'no-signals' = 'full', reset = false) =>
    seedFixture(pool, { schemas, profile, reset });
  const queries = () =>
    loadLakebaseQueries(join(__dirname, '../../../config/lakebase-queries'), {
      serving: schemas.serving.sql,
      results: schemas.results.sql,
      app: schemas.app.sql,
    });
  const rows = async (key: string, values: Record<string, string>) => {
    const query = queries().get(key)!;
    return (
      await pool.query(
        query.text,
        query.parameters.map((name) => values[name] ?? '')
      )
    ).rows;
  };

  beforeAll(() => {
    pool = new pg.Pool({ ...connection, max: 2 });
  });
  afterAll(async () => {
    for (const schema of Object.values(schemas)) await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    await pool.end();
  });

  it('seeds the core layer on an empty database and skips the layers whose tables do not exist yet', async () => {
    const report = await run();
    expect(report.find((layer) => layer.id === 'core')).toEqual({ id: 'core', status: 'applied' });
    // the images and signals tables come with the results baseline (the load steps create them), so those layers apply at once
    for (const id of ['images', 'signals']) {
      expect(
        report.find((layer) => layer.id === id),
        id
      ).toEqual({ id, status: 'applied' });
    }
    for (const id of ['workflow', 'team', 'review', 'runs']) {
      expect(
        report.find((layer) => layer.id === id),
        id
      ).toMatchObject({ status: 'skipped', reason: 'MISSING' });
    }
    expect(await count(`${schemas.serving.sql}.products`)).toBe(core.products.length);
    expect(await count(`${schemas.results.sql}.product_enrichment`)).toBe(core.enrichments.length);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const before = await count(`${schemas.app.sql}.audit_event`);
    const report = await run();
    expect(report.find((layer) => layer.id === 'core')).toEqual({ id: 'core', status: 'already' });
    expect(await count(`${schemas.app.sql}.audit_event`)).toBe(before);
    expect(await count(`${schemas.serving.sql}.products`)).toBe(core.products.length);
  });

  it('serves the existing catalog queries: overview, list, next in queue, detail', async () => {
    // as the fixture mode does: the seed first, then the migrations (the queries read what 010 adds)
    await runMigrations(pool, { directory: join(__dirname, '../../migrations'), schemas });
    const [overview] = await rows('catalog_overview', {});
    expect(overview.product_count).toBe(core.products.length);
    expect(overview.pending_count).toBe(
      core.showcase.states.NOT_ENRICHED.length + core.showcase.states.ENRICHING.length
    );
    const list = await rows('product_list', { page_size: '500', page_offset: '0' });
    expect(list).toHaveLength(core.products.length);
    const approved = await rows('product_list', { review: 'APPROVED', page_size: '500', page_offset: '0' });
    // PUBLISHED is APPROVED at base: the publication marker that tells them apart comes with the workflow layer
    expect(approved.map((row) => row.ean).sort()).toEqual(
      [...core.showcase.states.APPROVED, ...core.showcase.states.PUBLISHED].sort()
    );
    const next = await rows('next_in_queue', { ean: core.showcase.states.AWAITING_REVIEW[0]! });
    expect(next).toHaveLength(1);
    const [detail] = await rows('product_detail', { ean: core.showcase.batch.defect });
    expect(detail.status).toBe('ENRICHED');
    const attributes = await rows('product_attributes', { ean: core.showcase.batch.defect });
    expect(attributes.length).toBeGreaterThan(2);
  });

  it('creates the app tables the routes need, so the 409 and edit paths have somewhere to write', async () => {
    for (const table of [
      'product_review',
      'attribute_override',
      'audit_event',
      'attribute_evidence',
      'app_settings',
      'settings_event',
      'enrichment_request',
    ]) {
      await expect(count(`${schemas.app.sql}.${table}`)).resolves.toBeGreaterThanOrEqual(0);
    }
  });

  it('applies each extension layer once its tables exist, and the skip report then shrinks', async () => {
    await pool.query(FUTURE_TABLES_DDL(schemas));
    const report = await run();
    expect(report.filter((layer) => layer.id !== 'core').map((layer) => [layer.id, layer.status])).toEqual([
      ['workflow', 'applied'],
      ['team', 'applied'],
      ['review', 'applied'],
      ['runs', 'applied'],
      ['images', 'already'],
      ['signals', 'already'],
      ['batch', 'applied'],
    ]);
    expect(await count(`${schemas.app.sql}.batch_approval`)).toBe(1);
    expect(await count(`${schemas.app.sql}.team_member`)).toBe(3);
    expect(await count(`${schemas.app.sql}.attribute_check`)).toBe(3);
    expect(await count(`${schemas.app.sql}.rule_suggestion`)).toBe(1);
    expect(await count(`${schemas.results.sql}.product_image`)).toBe(5);
    expect(await count(`${schemas.results.sql}.publication`)).toBe(2);
    const open = await pool.query(
      `SELECT ean, stage FROM ${schemas.app.sql}.work_item WHERE state = 'RUNNING' AND stage = 'WRITE'`
    );
    expect(open.rows.map((row) => row.ean)).toEqual(core.showcase.states.ENRICHING);
    const failed = await pool.query(
      `SELECT DISTINCT error_code FROM ${schemas.app.sql}.work_item WHERE state = 'FAILED' ORDER BY 1`
    );
    expect(failed.rows.map((row) => row.error_code)).toEqual(['BLANK_SCREENSHOT', 'NO_SOURCES_FOUND']);
  });

  it('the no-signals profile never seeds signals', async () => {
    await run('full', true);
    await run('no-signals', true);
    expect(await count(`${schemas.app.sql}.product_review`)).toBeGreaterThan(0);
    const report = await run('no-signals', false);
    expect(report.find((layer) => layer.id === 'signals')).toMatchObject({ status: 'skipped', reason: 'PROFILE' });
  });

  it('reset re-seeds from scratch with the same counts', async () => {
    const before = await count(`${schemas.results.sql}.product_enrichment`);
    const report = await run('full', true);
    expect(report.find((layer) => layer.id === 'core')).toMatchObject({ status: 'applied' });
    expect(await count(`${schemas.results.sql}.product_enrichment`)).toBe(before);
  });
});
