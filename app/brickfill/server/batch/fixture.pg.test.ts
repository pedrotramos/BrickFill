import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { runMigrations } from '../db/migrate';
import { buildCoreDataset } from '../dev/seed/dataset';
import { seedFixture } from '../dev/seed';
import { setupCatalogRoutes } from '../routes/catalog-routes';
import { setupBatchRoutes } from '../routes/batch-routes';
import { runRoute } from '../routes/route-harness';

/**
 * The fixture scenario of guarded batch approval (design 11, BE-11): the fixture's batch category has 40 or more
 * products that pass every check and one seeded defect. The seeded batch is blocked by it; once the defect is removed
 * from the pool, a new batch releases. Runs when BRICKFILL_TEST_PG=1 (discrete BRICKFILL_TEST_PG_* variables).
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const core = buildCoreDataset();
const { category, defect } = core.showcase.batch;
const RITA = { 'x-forwarded-email': 'rita@x.com', 'x-forwarded-user': 'u-rita' };

interface Sample {
  ean: string;
  verdict: string | null;
}
interface BatchBody {
  id: string;
  size: number;
  eligibilityHash: string;
  sample: Sample[];
}
interface Body {
  batch?: BatchBody;
  eligible?: number;
  notEligible?: unknown;
  code?: string;
  reason?: string;
  state?: string;
  approved?: number;
  skipped?: unknown[];
}

describe.skipIf(!enabled)('guarded batch approval over the fixture catalog', () => {
  const tag = `bff_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  let pool: pg.Pool;
  let routes: { method: string; path: string; handlers: never[] }[];
  const envBefore = {
    app: process.env.LAKEBASE_APP_SCHEMA,
    results: process.env.LAKEBASE_RESULTS_SCHEMA,
    serving: process.env.LAKEBASE_SYNC_SCHEMA,
  };
  const call = async (
    method: string,
    path: string,
    params: Record<string, string> = {},
    body?: unknown,
    query?: Record<string, unknown>
  ) => {
    const route = routes.find((r) => r.method === method && r.path === path)!;
    const reply = await runRoute(route.handlers, { headers: RITA, params, body, query });
    return { status: reply.status, body: (reply.body ?? {}) as Body };
  };

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 8,
    });
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${A}`);
    await runMigrations(pool, { directory: join(__dirname, '..', 'migrations'), schemas });
    await seedFixture(pool, { schemas, profile: 'full', reset: false });
    process.env.LAKEBASE_APP_SCHEMA = schemas.app.name;
    process.env.LAKEBASE_RESULTS_SCHEMA = schemas.results.name;
    process.env.LAKEBASE_SYNC_SCHEMA = schemas.serving.name;
    installAuthz(
      createAuthz({
        db: pool,
        schema: A,
        env: { LAKEBASE_APP_SCHEMA: schemas.app.name, TIMEZONE_ID: 'UTC' },
        batchEnabled: () => true,
        ttlMs: 0,
      })
    );
    await pool.query(
      `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('rita@x.com', '{REVIEWER}', 't')
       ON CONFLICT (email) DO UPDATE SET roles = '{REVIEWER}'`
    );
    const recorded: typeof routes = [];
    const app = Object.fromEntries(
      ['get', 'post', 'put', 'delete'].map((method) => [
        method,
        (path: string, ...handlers: never[]) => void recorded.push({ method, path, handlers }),
      ])
    );
    const appkit = {
      lakebase: { query: (t: string, p?: unknown[]) => pool.query(t, p), pool },
      server: { extend: (fn: (a: never) => void) => fn(app as never) },
    };
    const volume = { exists: async () => true, upload: async () => undefined };
    await setupCatalogRoutes(
      appkit as never,
      { root: '/Volumes/main/brickfill/manual_evidence', volume: () => volume } as never
    );
    await setupBatchRoutes(appkit as never);
    routes = recorded;
    // this catalog has no pictures, and the default rules ask for one before approval: these tests are about the batch
    await pool.query(
      `INSERT INTO ${A}.app_settings (id, content_language, overrides, updated_by, updated_by_id)
       VALUES (1, 'en', '{"images_required": false}'::jsonb, 't', 't')
       ON CONFLICT (id) DO UPDATE SET overrides = ${A}.app_settings.overrides || EXCLUDED.overrides`
    );
  });
  afterAll(async () => {
    for (const [variable, value] of [
      ['LAKEBASE_APP_SCHEMA', envBefore.app],
      ['LAKEBASE_RESULTS_SCHEMA', envBefore.results],
      ['LAKEBASE_SYNC_SCHEMA', envBefore.serving],
    ] as const) {
      if (value === undefined) delete process.env[variable];
      else process.env[variable] = value;
    }
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${schemas.results.sql}, ${schemas.serving.sql} CASCADE`);
    await pool.end();
  });

  it('finds 40 or more eligible products in the batch category, the defect among them (rules cannot see it)', async () => {
    const reply = await call('get', '/api/review/batch/eligibility', {}, undefined, { category });
    expect(reply.status).toBe(200);
    expect(reply.body.eligible).toBe(40);
    // three phones carry an accepted check on a CRITICAL attribute (the review layer): a rule did not verify it
    expect(reply.body.notEligible).toEqual([{ reason: 'CRITICAL_NOT_VERIFIED', count: 3 }]);
    const inBatch = await pool.query(`SELECT 1 FROM ${A}.batch_approval_item WHERE ean = $1`, [defect]);
    expect(inBatch.rows).toHaveLength(1);
  });

  it('is blocked by the seeded defect: the fixture batch holds it in its sample, judged DEFECT, and cannot be released', async () => {
    const id = (await pool.query(`SELECT id::text AS id FROM ${A}.batch_approval`)).rows[0]!.id as string;
    const read = await call('get', '/api/review/batch/:id', { id });
    const batch = read.body.batch!;
    expect(batch).toMatchObject({ state: 'BLOCKED', locked: true, lockedReason: 'DEFECTS_ABOVE_LIMIT' });
    expect(batch.sample.find((item: Sample) => item.ean === defect)).toMatchObject({ verdict: 'DEFECT' });
    const release = await call(
      'post',
      '/api/review/batch/:id/release',
      { id },
      { eligibilityHash: batch.eligibilityHash }
    );
    expect(release.status).toBe(409);
    expect(release.body).toMatchObject({ code: 'BATCH_LOCKED', reason: 'DEFECTS_ABOVE_LIMIT' });
    const approved = await pool.query(`SELECT 1 FROM ${A}.product_review WHERE decided_via = 'BATCH'`);
    expect(approved.rows).toHaveLength(0);
  });

  it('releases once the defect is removed: the reviewer corrects the product, a new batch holds the rest', async () => {
    const oldId = (await pool.query(`SELECT id::text AS id FROM ${A}.batch_approval`)).rows[0]!.id as string;
    // the reviewer fixes the wrong value (the page says 256 GB)
    const fix = await call(
      'post',
      '/api/products/:ean/attribute-overrides',
      { ean: defect },
      {
        attributeCode: 'storage',
        attributeName: 'Storage',
        value: '256 GB',
        reason: 'The manufacturer page says 256 GB.',
        evidence: { sourceUrl: 'https://shop.example.com/p/spec', excerpt: 'Storage: 256 GB' },
      }
    );
    expect(fix.status, JSON.stringify(fix.body)).toBeLessThan(300);
    expect((await call('post', '/api/review/batch/:id/cancel', { id: oldId })).status).toBe(200);

    const created = await call('post', '/api/review/batch', {}, { categoryId: category });
    expect(created.status).toBe(201);
    const batch = created.body.batch!;
    expect(batch.sample.map((item: Sample) => item.ean)).not.toContain(defect);
    const total = batch.size;
    expect(total).toBe(39);
    for (const item of batch.sample) {
      expect(
        (await call('put', '/api/review/batch/:id/sample/:ean', { id: batch.id, ean: item.ean }, { verdict: 'PASS' }))
          .status
      ).toBe(200);
    }
    const released = await call(
      'post',
      '/api/review/batch/:id/release',
      { id: batch.id },
      { eligibilityHash: batch.eligibilityHash }
    );
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ state: 'RELEASED', approved: total, skipped: [] });
    const decided = await pool.query(`SELECT product_ean FROM ${A}.product_review WHERE decided_via = 'BATCH'`);
    expect(decided.rows).toHaveLength(total);
    expect(decided.rows.map((row) => row.product_ean)).not.toContain(defect);
  });
});
