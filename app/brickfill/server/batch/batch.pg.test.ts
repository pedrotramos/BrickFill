import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { registerImageFactsProvider } from '../blockers';
import { readImageFacts } from '../images/store';
import { runMigrations } from '../db/migrate';
import { setupCatalogRoutes } from '../routes/catalog-routes';
import { setupBatchRoutes } from '../routes/batch-routes';
import { setupImageRoutes } from '../routes/image-routes';
import { runRoute, type RouteReply } from '../routes/route-harness';
import { DEFAULT_BATCH_POLICY } from './policy';
import { drawSample } from './sample';

/**
 * Guarded batch approval (BE-11, design 4.8) at route level on a real Postgres: eligibility with reasons, the seeded
 * sample, the lock until the sample is complete and its defects are within the limit, BATCH_CHANGED and
 * SAMPLE_TOO_SMALL, and one audited per-product approval with decided_via = 'BATCH'. Runs when BRICKFILL_TEST_PG=1
 * with discrete BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD (a throwaway database; never a URL).
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');
const fixtureSql = join(process.cwd(), '..', '..', 'scripts', 'dev-fixtures', 'sql');

const as = (email: string, id: string) => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const RITA = as('rita@x.com', 'u-rita');
const BIA = as('bia@x.com', 'u-bia');
const ANA = as('ana@x.com', 'u-ana');
const REQUESTER = as('req@x.com', 'u-req');
const EDITOR = as('rex@x.com', 'u-rex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SampleItem {
  ean: string;
  title: string | null;
  subcategoryId: string | null;
  verdict: 'PASS' | 'DEFECT' | null;
  defectReason: string | null;
}
interface BatchBody {
  id: string;
  state: string;
  categoryId: string;
  size: number;
  sampleSize: number;
  seed: string;
  ruleVersion: number;
  eligibilityHash: string;
  sample: SampleItem[];
  progress: { reviewed: number; total: number; defects: number; maxDefects: number };
  locked: boolean;
  lockedReason: string | null;
  releasedBy: string | null;
}
interface Body {
  code?: string;
  error?: string;
  batch?: BatchBody;
  reused?: boolean;
  eligible?: number;
  scanned?: number;
  maxSize?: number;
  sampleSize?: number;
  eligibilityHash?: string;
  notEligible?: { reason: string; count: number }[];
  approved?: number;
  skipped?: { ean: string; reason: string }[];
  dropped?: { ean: string; reason: string }[];
  alreadyReleased?: boolean;
  reason?: string;
  conflict?: { latestEventId: string | null };
  [key: string]: unknown;
}
type Reply = Omit<RouteReply, 'body'> & { body?: Body };

describe.skipIf(!enabled)('guarded batch approval on Postgres', () => {
  const tag = `bfb_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  const R = schemas.results.sql;
  const V = schemas.serving.sql;
  let pool: pg.Pool;
  let routes: { method: string; path: string; handlers: never[] }[];
  let batchEnabledFlag = true;
  const envBefore = {
    app: process.env.LAKEBASE_APP_SCHEMA,
    results: process.env.LAKEBASE_RESULTS_SCHEMA,
    serving: process.env.LAKEBASE_SYNC_SCHEMA,
  };
  let counter = 0;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const newEan = () => `7${String(Date.now() % 1e6).padStart(6, '0')}${String(++counter).padStart(6, '0')}`;
  const newCategory = () => `cat-${tag}-${++counter}`;
  const setBatchSetting = async (on: boolean | null) =>
    pool.query(
      `INSERT INTO ${A}.app_settings (id, content_language, overrides, updated_by, updated_by_id)
       VALUES (1, 'en', $1::jsonb, 't', 't')
       ON CONFLICT (id) DO UPDATE SET overrides = EXCLUDED.overrides`,
      [JSON.stringify(on === null ? {} : { batch_enabled: on })]
    );

  interface Options {
    category: string;
    subcategory?: string;
    /** WARNING issue on the result. */
    warning?: boolean;
    /** A required STANDARD attribute without evidence. */
    requiredNoEvidence?: boolean;
    /** The CRITICAL attribute (weight) has evidence but a low confidence: a person must check it. */
    criticalLowConfidence?: boolean;
    /** The CRITICAL attribute (weight) has no evidence at all. */
    criticalNoEvidence?: boolean;
    image?: { consistency: number; verdicts: string[]; confirmed?: boolean; run?: string };
  }

  /** A product that is eligible unless an option says otherwise: result on run-1, evidence everywhere, no issue. */
  async function product(options: Options) {
    const ean = newEan();
    const subcategory = options.subcategory ?? 'sub-1';
    await pool.query(
      `INSERT INTO ${V}.products (gtin, product_id, title, brand, category_id, category, subcategory_id, subcategory, is_active)
       VALUES ($1, $1, $2, 'Acme', $3, $3, $4, $4, TRUE)`,
      [ean, `Product ${ean}`, options.category, subcategory]
    );
    await pool.query(
      `INSERT INTO ${R}.product_enrichment
         (ean, run_id, status, result_json, created_at, generated_title, category_id, category, subcategory_id, content_profile)
       VALUES ($1, 'run-1', 'OK', '{}', NOW() AT TIME ZONE 'UTC', $2, $3, $3, $4, 'default')`,
      [ean, `Product ${ean}`, options.category, subcategory]
    );
    const attributes = [
      {
        code: 'weight',
        value: '1 kg',
        required: true,
        confidence: options.criticalLowConfidence ? 0.5 : 0.9,
        evidence: options.criticalNoEvidence ? [] : ['https://example.com/spec'],
      },
      {
        code: 'color',
        value: 'red',
        required: true,
        confidence: 0.9,
        evidence: options.requiredNoEvidence ? [] : ['https://example.com/spec'],
      },
    ];
    let row = 0;
    for (const a of attributes) {
      row += 1;
      await pool.query(
        `INSERT INTO ${R}.product_attribute
           (run_id, ean, row_id, attribute_code, attribute_name, attribute_value, required, applicable, confidence, evidence_urls_json)
         VALUES ('run-1', $1, $2, $3, $3, $4, $5, TRUE, $6, $7)`,
        [ean, row, a.code, a.value, a.required, a.confidence, JSON.stringify(a.evidence)]
      );
    }
    if (options.warning) {
      await pool.query(
        `INSERT INTO ${R}.validation_issue (run_id, ean, row_id, issue_code, severity, field, message)
         VALUES ('run-1', $1, 1, 'TITLE_TOO_LONG', 'WARNING', 'title', 'm')`,
        [ean]
      );
    }
    if (options.image) {
      const imageRun = options.image.run ?? 'run-1';
      await pool.query(
        `INSERT INTO ${R}.product_image_set (ean, run_id, consistency_score, selected_count) VALUES ($1, $4, $2, $3)`,
        [ean, options.image.consistency, options.image.verdicts.length, imageRun]
      );
      let position = 0;
      for (const verdict of options.image.verdicts) {
        position += 1;
        await pool.query(
          `INSERT INTO ${R}.product_image
             (ean, image_id, origin, last_seen_run_id, status, verdict, proposed_selected, proposed_position, normalized_path)
           VALUES ($1, $2, 'SCRAPED', $5, 'NORMALIZED', $3, TRUE, $4, 'images/x/normalized.jpg')`,
          [ean, `img-${position}`, verdict, position, imageRun]
        );
      }
      if (options.image.confirmed) {
        await pool.query(
          `INSERT INTO ${A}.image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id)
           VALUES ($1, $2, 't', NOW(), 0)`,
          [ean, imageRun]
        );
      }
    }
    return ean;
  }
  const many = (category: string, count: number, subcategories = ['sub-1', 'sub-2', 'sub-3']) =>
    Promise.all(
      Array.from({ length: count }, (_, i) =>
        product({ category, subcategory: subcategories[i % subcategories.length] })
      )
    );

  async function call(
    method: string,
    path: string,
    params: Record<string, string> = {},
    options: { headers?: Record<string, string>; body?: unknown; query?: Record<string, unknown> } = {}
  ): Promise<Reply> {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return (await runRoute(route.handlers, {
      headers: options.headers ?? RITA,
      body: options.body,
      params,
      query: options.query,
    })) as Reply;
  }
  const eligibility = (categoryId: string, headers: Record<string, string> = RITA) =>
    call('get', '/api/review/batch/eligibility', {}, { headers, query: { category: categoryId } });
  const create = (categoryId: string, headers: Record<string, string> = RITA, extra: Record<string, unknown> = {}) =>
    call('post', '/api/review/batch', {}, { headers, body: { categoryId, ...extra } });
  const read = (id: string, headers: Record<string, string> = RITA) =>
    call('get', '/api/review/batch/:id', { id }, { headers });
  const verdict = (id: string, ean: string, body: unknown, headers: Record<string, string> = RITA) =>
    call('put', '/api/review/batch/:id/sample/:ean', { id, ean }, { headers, body });
  const release = (id: string, eligibilityHash: unknown, headers: Record<string, string> = RITA) =>
    call('post', '/api/review/batch/:id/release', { id }, { headers, body: { eligibilityHash } });
  const cancel = (id: string, headers: Record<string, string> = RITA) =>
    call('post', '/api/review/batch/:id/cancel', { id }, { headers });
  const edit = (ean: string, headers: Record<string, string> = RITA) =>
    call(
      'post',
      '/api/products/:ean/attribute-overrides',
      { ean },
      {
        headers,
        body: { attributeCode: 'color', attributeName: 'color', value: 'blue', reason: 'a long enough reason' },
      }
    );
  const reviewOf = async (ean: string) =>
    (
      await rows(
        `SELECT status, decided_via, batch_id::text AS batch_id FROM ${A}.product_review WHERE product_ean = $1`,
        [ean]
      )
    )[0];

  /** A batch of a fresh category of `count` eligible products, with every sample item judged `PASS`. */
  async function readyBatch(count = 12) {
    const category = newCategory();
    const eans = await many(category, count);
    const made = await create(category);
    expect(made.status).toBe(201);
    const batch = made.body!.batch!;
    for (const item of batch.sample) expect((await verdict(batch.id, item.ean, { verdict: 'PASS' })).status).toBe(200);
    return { category, eans, batch };
  }

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 8,
    });
    await runMigrations(pool, { directory: migrationsDir, schemas });
    for (const file of ['serving_baseline.sql', 'results_baseline.sql']) {
      await pool.query(
        readFileSync(join(fixtureSql, file), 'utf8')
          .replace(/\{\{results\}\}/g, R)
          .replace(/\{\{serving\}\}/g, V)
          .replace(/\{\{app\}\}/g, A)
      );
    }
    await pool.query(
      `CREATE TABLE ${R}.publication (ean TEXT PRIMARY KEY, run_id TEXT, decision_updated_at TIMESTAMPTZ,
         published_at TIMESTAMPTZ, publish_job_run_id BIGINT)`
    );
    await pool.query(
      `INSERT INTO ${R}.attribute_requirement_source (subcategory_id, attribute_id, attribute_name, unit, attribute_role)
       SELECT s, a, a, CASE WHEN a = 'weight' THEN 'kg' END, NULL
       FROM unnest(ARRAY['sub-1', 'sub-2', 'sub-3']) s, unnest(ARRAY['weight', 'color']) a`
    );
    process.env.LAKEBASE_APP_SCHEMA = schemas.app.name;
    process.env.LAKEBASE_RESULTS_SCHEMA = schemas.results.name;
    process.env.LAKEBASE_SYNC_SCHEMA = schemas.serving.name;
    installAuthz(
      createAuthz({
        db: pool,
        schema: A,
        env: { LAKEBASE_APP_SCHEMA: schemas.app.name, APP_ADMINS: 'ana@x.com', TIMEZONE_ID: 'UTC' },
        batchEnabled: () => batchEnabledFlag,
        ttlMs: 0,
      })
    );
    await pool.query(
      `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES
         ('rita@x.com', '{REVIEWER}', 't'), ('bia@x.com', '{REVIEWER}', 't'), ('req@x.com', '{REQUESTER}', 't'),
         ('ana@x.com', '{ADMIN}', 't'), ('rex@x.com', '{RULES_EDITOR}', 't')
       ON CONFLICT (email) DO NOTHING`
    );
    await setBatchSetting(true);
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
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${R}, ${V} CASCADE`);
    await pool.end();
  });

  describe('migration 050_batch', () => {
    it('creates the batch tables, is safe to run again, and refuses values outside the vocabularies', async () => {
      const again = await runMigrations(pool, { directory: migrationsDir, schemas });
      expect(again.applied).toEqual([]);
      expect(again.skipped).toContain('050_batch');
      for (const table of ['batch_approval', 'batch_approval_item']) {
        expect((await rows(`SELECT to_regclass($1) IS NOT NULL AS found`, [`${A}.${table}`]))[0]?.found, table).toBe(
          true
        );
      }
      await expect(
        pool.query(
          `INSERT INTO ${A}.batch_approval (id, category_scope, created_by, rule_json, rule_version, seed, size, sample_size, state, eligibility_hash)
           VALUES (gen_random_uuid(), '{}', 'm', '{}', 1, 's', 1, 1, 'DONE', 'h')`
        )
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.batch_approval_item (batch_id, ean, run_id, is_sample, sample_verdict)
           VALUES (gen_random_uuid(), '1', 'r', TRUE, 'MAYBE')`
        )
      ).rejects.toThrow();
    });
  });

  describe('who may use it', () => {
    it('refuses everyone while batch.enabled is off, even an administrator, and says why', async () => {
      await setBatchSetting(false);
      try {
        for (const headers of [RITA, ANA]) {
          const reply = await eligibility(newCategory(), headers);
          expect(reply.status).toBe(403);
          expect(reply.body?.code).toBe('BATCH_DISABLED');
        }
        await setBatchSetting(null);
        expect((await create(newCategory(), ANA)).body?.code).toBe('BATCH_DISABLED');
      } finally {
        await setBatchSetting(true);
      }
    });

    it('needs the review.batch capability: a reviewer or an administrator while the switch is on, whatever the role cache believes', async () => {
      batchEnabledFlag = false; // the role service's remembered switch is stale: the answer must not depend on it
      try {
        expect((await eligibility(newCategory(), RITA)).status).toBe(200);
        expect((await eligibility(newCategory(), ANA)).status).toBe(200);
      } finally {
        batchEnabledFlag = true;
      }
      expect((await eligibility(newCategory(), RITA)).status).toBe(200);
    });

    it('the switch comes first: with it off every identified person gets 403 BATCH_DISABLED, whatever their role and however stale the role cache', async () => {
      const everyone = [RITA, REQUESTER, ANA, EDITOR];
      for (const believesEnabled of [true, false]) {
        batchEnabledFlag = believesEnabled; // what the (cached) role service thinks the switch is
        await setBatchSetting(false);
        try {
          for (const headers of everyone) {
            for (const reply of [
              await eligibility(newCategory(), headers),
              await create(newCategory(), headers),
              await read(randomUUID(), headers),
              await cancel(randomUUID(), headers),
            ]) {
              expect(reply.status, JSON.stringify(headers)).toBe(403);
              expect(reply.body?.code, JSON.stringify(headers)).toBe('BATCH_DISABLED');
            }
          }
          expect((await eligibility('c', {})).status).toBe(401); // no identity: 401, switch or not
        } finally {
          await setBatchSetting(true);
          batchEnabledFlag = true;
        }
      }
    });

    it('with the switch on: a reviewer and an administrator are in; a requester and a rules editor get 403 FORBIDDEN, on a stale role cache too', async () => {
      for (const believesEnabled of [true, false]) {
        batchEnabledFlag = believesEnabled;
        try {
          for (const headers of [RITA, ANA]) expect((await eligibility(newCategory(), headers)).status).toBe(200);
          for (const headers of [REQUESTER, EDITOR]) {
            const refused = await eligibility(newCategory(), headers);
            expect(refused.status).toBe(403);
            expect(refused.body?.code).toBe('FORBIDDEN');
          }
        } finally {
          batchEnabledFlag = true;
        }
      }
    });

    it('reads the role fresh on every batch route: a role changed in the database counts at once, in both directions, with a role cache that remembers', async () => {
      const FLIP = as('flip@x.com', 'u-flip');
      const caching = createAuthz({
        db: pool,
        schema: A,
        env: { LAKEBASE_APP_SCHEMA: schemas.app.name, APP_ADMINS: 'ana@x.com', TIMEZONE_ID: 'UTC' },
        batchEnabled: () => true,
        ttlMs: 60_000, // the roles are remembered for a minute: only a fresh read can see the change below
      });
      installAuthz(caching);
      try {
        await pool.query(
          `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('flip@x.com', '{REVIEWER}', 't')
             ON CONFLICT (email) DO UPDATE SET roles = '{REVIEWER}'`
        );
        expect((await eligibility(newCategory(), FLIP)).status).toBe(200); // primed as a reviewer
        expect((await caching.access('flip@x.com')).roles).toEqual(['REVIEWER']);
        await pool.query(`UPDATE ${A}.team_member SET roles = '{REQUESTER}' WHERE email = 'flip@x.com'`);
        expect((await caching.access('flip@x.com')).roles).toEqual(['REVIEWER']); // the cache still believes it
        for (const reply of [
          await eligibility(newCategory(), FLIP),
          await create(newCategory(), FLIP),
          await read(randomUUID(), FLIP),
          await cancel(randomUUID(), FLIP),
        ]) {
          expect(reply.status).toBe(403);
          expect(reply.body?.code).toBe('FORBIDDEN');
        }
        // and the reverse: a grant takes effect at once too, while the cache still remembers the requester
        expect((await caching.access('flip@x.com')).roles).toEqual(['REQUESTER']);
        await pool.query(`UPDATE ${A}.team_member SET roles = '{REVIEWER}' WHERE email = 'flip@x.com'`);
        expect((await caching.access('flip@x.com')).roles).toEqual(['REQUESTER']); // stale the other way
        expect((await eligibility(newCategory(), FLIP)).status).toBe(200);
        // a person taken off the team loses it at once as well
        await pool.query(`UPDATE ${A}.team_member SET active = FALSE WHERE email = 'flip@x.com'`);
        expect((await eligibility(newCategory(), FLIP)).body?.code).toBe('FORBIDDEN');
      } finally {
        await pool.query(`DELETE FROM ${A}.team_member WHERE email = 'flip@x.com'`);
        installAuthz(
          createAuthz({
            db: pool,
            schema: A,
            env: { LAKEBASE_APP_SCHEMA: schemas.app.name, APP_ADMINS: 'ana@x.com', TIMEZONE_ID: 'UTC' },
            batchEnabled: () => batchEnabledFlag,
            ttlMs: 0,
          })
        );
      }
    });

    it('answers 401 without a signed-in user and 403 to a requester, on every route', async () => {
      const { batch } = await readyBatch(6);
      const anonymous = {};
      expect((await eligibility('c', anonymous)).status).toBe(401);
      expect((await create('c', anonymous)).status).toBe(401);
      expect((await read(batch.id, anonymous)).status).toBe(401);
      expect((await verdict(batch.id, batch.sample[0]!.ean, { verdict: 'PASS' }, anonymous)).status).toBe(401);
      expect((await release(batch.id, batch.eligibilityHash, anonymous)).status).toBe(401);
      expect((await cancel(batch.id, anonymous)).status).toBe(401);
      expect((await eligibility('c', REQUESTER)).status).toBe(403);
      expect((await create('c', REQUESTER)).status).toBe(403);
      expect((await release(batch.id, batch.eligibilityHash, REQUESTER)).status).toBe(403);
      expect(await reviewOf(batch.sample[0]!.ean)).toBeUndefined();
    });
  });

  describe('eligibility', () => {
    it('counts the eligible products and gives every other one a reason', async () => {
      const category = newCategory();
      const eligible = await many(category, 7);
      const inReview = await product({ category });
      expect((await edit(inReview)).status).toBeLessThan(300); // a person acted since the result
      await product({ category, warning: true });
      await product({ category, requiredNoEvidence: true });
      await product({ category, criticalLowConfidence: true });
      await product({ category, criticalNoEvidence: true });
      await product({ category, image: { consistency: 60, verdicts: ['GOOD', 'GOOD'] } });
      await product({ category, image: { consistency: 95, verdicts: ['GOOD', 'CHECK'] } });
      // good and consistent but not confirmed: the single approval would be blocked, so the batch leaves it out
      await product({ category, image: { consistency: 90, verdicts: ['GOOD', 'GOOD'] } });
      // confirmed by a person for the current run: in
      await product({ category, image: { consistency: 90, verdicts: ['GOOD', 'GOOD'], confirmed: true } });
      const reply = await eligibility(category);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        categoryId: category,
        eligible: 8,
        scanned: 16,
        truncated: false,
        maxSize: 200,
      });
      expect(reply.body?.sampleSize).toBe(5);
      expect(reply.body?.eligibilityHash).toMatch(/^[0-9a-f]{64}$/);
      const reasons = Object.fromEntries(reply.body!.notEligible!.map((r) => [r.reason, r.count]));
      expect(reasons).toEqual({
        NOT_AWAITING_REVIEW: 1,
        VALIDATION_ISSUES: 1,
        REQUIRED_WITHOUT_EVIDENCE: 1,
        CRITICAL_NOT_VERIFIED: 2,
        IMAGES_NOT_READY: 3,
      });
      expect(eligible.length + 1).toBe(8);
    });

    it('reports an empty category as zero eligible, and a malformed one as a 400', async () => {
      const empty = await eligibility(newCategory());
      expect(empty.status).toBe(200);
      expect(empty.body).toMatchObject({ eligible: 0, scanned: 0, notEligible: [] });
      for (const bad of [undefined, '', 'x'.repeat(300), ['a', 'b']]) {
        const reply = await call('get', '/api/review/batch/eligibility', {}, { query: { category: bad } });
        expect(reply.status, String(bad)).toBe(400);
        expect(reply.body?.code).toBe('INVALID_BATCH');
      }
    });

    it('gives the same hash while nothing changes and another one after a change', async () => {
      const category = newCategory();
      await many(category, 6);
      const first = await eligibility(category);
      expect((await eligibility(category)).body?.eligibilityHash).toBe(first.body?.eligibilityHash);
      await product({ category });
      expect((await eligibility(category)).body?.eligibilityHash).not.toBe(first.body?.eligibilityHash);
    });
  });

  describe('creating a batch and drawing the sample', () => {
    it('draws a stratified sample on the server, with the batch id as seed, and stores the rule it used', async () => {
      const category = newCategory();
      const eans = await many(category, 40);
      const reply = await create(category);
      expect(reply.status).toBe(201);
      const batch = reply.body!.batch!;
      expect(batch.id).toMatch(UUID);
      expect(batch).toMatchObject({
        state: 'SAMPLING',
        categoryId: category,
        size: 40,
        sampleSize: 5,
        seed: batch.id,
        ruleVersion: 1,
        locked: true,
        lockedReason: 'SAMPLE_INCOMPLETE',
        releasedBy: null,
        progress: { reviewed: 0, total: 5, defects: 0, maxDefects: 0 },
      });
      expect(batch.sample).toHaveLength(5);
      expect(batch.sample.every((item) => item.verdict === null)).toBe(true);
      expect(new Set(batch.sample.map((item) => item.subcategoryId))).toEqual(new Set(['sub-1', 'sub-2', 'sub-3']));
      // the draw is reproducible from the stored seed: same seed, same sample
      const candidates = eans.map((ean, i) => ({ ean, stratum: ['sub-1', 'sub-2', 'sub-3'][i % 3]! }));
      expect(batch.sample.map((item) => item.ean)).toEqual(drawSample(candidates, batch.id, 5));
      const stored = await rows(`SELECT rule_json, rule_version, seed FROM ${A}.batch_approval WHERE id = $1`, [
        batch.id,
      ]);
      expect(stored[0]).toMatchObject({ rule_version: 1, seed: batch.id });
      expect(stored[0]?.rule_json).toMatchObject({
        sampleRate: DEFAULT_BATCH_POLICY.sampleRate,
        sampleMin: 5,
        sampleMax: 25,
        maxDefects: 0,
        maxSize: 200,
      });
      const items = await rows(`SELECT ean, is_sample FROM ${A}.batch_approval_item WHERE batch_id = $1`, [batch.id]);
      expect(items).toHaveLength(40);
      expect(
        items
          .filter((item) => item.is_sample)
          .map((item) => item.ean)
          .sort()
      ).toEqual(batch.sample.map((item) => item.ean));
      // reading it back gives the same batch
      expect((await read(batch.id)).body?.batch).toEqual(batch);
    });

    it('lets the client choose nothing: a list of products, a seed or a sample in the body is refused', async () => {
      const category = newCategory();
      const eans = await many(category, 10);
      for (const extra of [
        { eans },
        { seed: 'mine' },
        { sample: eans.slice(0, 5) },
        { sampleSize: 1 },
        { size: 9999 },
      ]) {
        const reply = await create(category, RITA, extra);
        expect(reply.status, JSON.stringify(Object.keys(extra))).toBe(400);
        expect(reply.body?.code).toBe('INVALID_BATCH');
      }
      expect(
        (await rows(`SELECT 1 FROM ${A}.batch_approval WHERE category_scope->>'categoryId' = $1`, [category])).length
      ).toBe(0);
    });

    it('caps the batch at batch.max_size and refuses an empty one', async () => {
      const empty = await create(newCategory());
      expect(empty.status).toBe(409);
      expect(empty.body?.code).toBe('BATCH_EMPTY');
      const category = newCategory();
      await many(category, 210);
      const reply = await create(category);
      expect(reply.status).toBe(201);
      expect(reply.body?.batch).toMatchObject({ size: 200, sampleSize: 20 });
      expect(
        (
          await rows(`SELECT COUNT(*)::int AS n FROM ${A}.batch_approval_item WHERE batch_id = $1`, [
            reply.body!.batch!.id,
          ])
        )[0]?.n
      ).toBe(200);
    });

    it('asked twice for the same unchanged scope, gives the open batch back instead of a second one', async () => {
      const category = newCategory();
      await many(category, 12);
      const first = await create(category);
      const again = await create(category);
      expect(again.status).toBe(200);
      expect(again.body?.reused).toBe(true);
      expect(again.body?.batch?.id).toBe(first.body?.batch?.id);
      // after a change the old draw no longer describes the category: a new batch, the old one cancelled
      await product({ category });
      const third = await create(category);
      expect(third.status).toBe(201);
      expect(third.body?.batch?.id).not.toBe(first.body?.batch?.id);
      expect((await read(first.body!.batch!.id)).body?.batch?.state).toBe('CANCELLED');
    });
  });

  describe('judging the sample', () => {
    it('records a verdict per sample product and the person who gave it; a product outside the sample is refused', async () => {
      const category = newCategory();
      const eans = await many(category, 12);
      const batch = (await create(category)).body!.batch!;
      const [first] = batch.sample;
      const reply = await verdict(batch.id, first!.ean, { verdict: 'PASS' }, BIA);
      expect(reply.status).toBe(200);
      expect(reply.body?.batch?.sample.find((item) => item.ean === first!.ean)?.verdict).toBe('PASS');
      expect(reply.body?.batch?.progress).toMatchObject({ reviewed: 1, total: 5 });
      const stored = await rows(`SELECT verdict_by FROM ${A}.batch_approval_item WHERE batch_id = $1 AND ean = $2`, [
        batch.id,
        first!.ean,
      ]);
      expect(stored[0]?.verdict_by).toBe('bia@x.com');
      const outside = eans.find((ean) => !batch.sample.some((item) => item.ean === ean))!;
      const refused = await verdict(batch.id, outside, { verdict: 'PASS' });
      expect(refused.status).toBe(404);
      expect(refused.body?.code).toBe('NOT_IN_SAMPLE');
    });

    it('blocks the release when the defects pass the limit, and unblocks it when the verdict is corrected', async () => {
      const category = newCategory();
      await many(category, 12);
      const batch = (await create(category)).body!.batch!;
      for (const item of batch.sample.slice(1)) await verdict(batch.id, item.ean, { verdict: 'PASS' });
      const flagged = await verdict(batch.id, batch.sample[0]!.ean, {
        verdict: 'DEFECT',
        defectReason: 'WRONG_VARIANT',
      });
      expect(flagged.body?.batch).toMatchObject({
        state: 'BLOCKED',
        locked: true,
        lockedReason: 'DEFECTS_ABOVE_LIMIT',
        progress: { reviewed: 5, total: 5, defects: 1, maxDefects: 0 },
      });
      const locked = await release(batch.id, batch.eligibilityHash);
      expect(locked.status).toBe(409);
      expect(locked.body?.code).toBe('BATCH_LOCKED');
      expect(locked.body?.reason).toBe('DEFECTS_ABOVE_LIMIT');
      for (const item of batch.sample) expect(await reviewOf(item.ean)).toBeUndefined();
      const fixed = await verdict(batch.id, batch.sample[0]!.ean, { verdict: 'PASS' });
      expect(fixed.body?.batch).toMatchObject({ state: 'SAMPLING', locked: false, lockedReason: null });
      expect((await release(batch.id, batch.eligibilityHash)).status).toBe(200);
    });

    it('needs a reason for a defect, and takes the Rules suggestion exactly as a rejection does', async () => {
      const category = newCategory();
      await many(category, 12);
      const batch = (await create(category)).body!.batch!;
      const target = batch.sample[0]!.ean;
      for (const bad of [
        {},
        { verdict: 'MAYBE' },
        { verdict: 'DEFECT' },
        { verdict: 'DEFECT', defectReason: 'NOPE' },
        { verdict: 'DEFECT', defectReason: 'OTHER' },
        { verdict: 'PASS', extra: 1 },
      ]) {
        const reply = await verdict(batch.id, target, bad);
        expect(reply.status, JSON.stringify(bad)).toBe(400);
        expect(reply.body?.code).toBe('INVALID_BATCH');
      }
      const reply = await verdict(batch.id, target, {
        verdict: 'DEFECT',
        defectReason: 'VALUE_CONTRADICTS_SOURCE',
        suggestRule: { scope: 'SUBCATEGORY' },
      });
      expect(reply.status).toBe(200);
      const suggestion = await rows(
        `SELECT scope, scope_id, reason_code, example_eans, created_by FROM ${A}.rule_suggestion WHERE $1 = ANY (example_eans)`,
        [target]
      );
      expect(suggestion[0]).toMatchObject({
        scope: 'SUBCATEGORY',
        reason_code: 'VALUE_CONTRADICTS_SOURCE',
        created_by: 'rita@x.com',
      });
      const events = await rows(`SELECT event_type, rule_id FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id`, [
        target,
      ]);
      expect(events.map((e) => e.event_type)).toContain('RULE_SUGGESTED');
    });

    it('cannot judge a batch that was released or cancelled', async () => {
      const { batch } = await readyBatch(8);
      expect((await release(batch.id, batch.eligibilityHash)).status).toBe(200);
      const late = await verdict(batch.id, batch.sample[0]!.ean, { verdict: 'DEFECT', defectReason: 'WRONG_VARIANT' });
      expect(late.status).toBe(409);
      expect(late.body?.code).toBe('BATCH_CLOSED');
    });
  });

  describe('the release lock', () => {
    it('stays locked until every sample product has a verdict, and approves nothing meanwhile', async () => {
      const category = newCategory();
      const eans = await many(category, 12);
      const batch = (await create(category)).body!.batch!;
      await verdict(batch.id, batch.sample[0]!.ean, { verdict: 'PASS' });
      const locked = await release(batch.id, batch.eligibilityHash);
      expect(locked.status).toBe(409);
      expect(locked.body).toMatchObject({ code: 'BATCH_LOCKED', reason: 'SAMPLE_INCOMPLETE' });
      expect(
        typeof locked.body?.conflict?.latestEventId === 'string' || locked.body?.conflict?.latestEventId === null
      ).toBe(true);
      for (const ean of eans) expect(await reviewOf(ean)).toBeUndefined();
    });

    it('tolerates up to batch.max_defects when the policy allows it', async () => {
      const policy = { ...DEFAULT_BATCH_POLICY, maxDefects: 1 };
      const recorded: typeof routes = [];
      const app = Object.fromEntries(
        ['get', 'post', 'put', 'delete'].map((method) => [
          method,
          (path: string, ...handlers: never[]) => void recorded.push({ method, path, handlers }),
        ])
      );
      await setupBatchRoutes(
        {
          lakebase: { query: (t: string, p?: unknown[]) => pool.query(t, p), pool },
          server: { extend: (fn: (a: never) => void) => fn(app as never) },
        } as never,
        { policy }
      );
      const saved = routes;
      routes = recorded;
      try {
        const category = newCategory();
        await many(category, 12);
        const batch = (await create(category)).body!.batch!;
        for (const item of batch.sample) await verdict(batch.id, item.ean, { verdict: 'PASS' });
        const flagged = await verdict(batch.id, batch.sample[0]!.ean, {
          verdict: 'DEFECT',
          defectReason: 'WRONG_VARIANT',
        });
        expect(flagged.body?.batch).toMatchObject({
          state: 'SAMPLING',
          locked: false,
          progress: { defects: 1, maxDefects: 1 },
        });
        expect((await release(batch.id, batch.eligibilityHash)).status).toBe(200);
      } finally {
        routes = saved;
      }
    });

    it('refuses a release without the hash the person confirmed, or with a stale one', async () => {
      const { batch } = await readyBatch(8);
      for (const bad of [undefined, null, '', 123, 'x'.repeat(500)]) {
        const reply = await release(batch.id, bad);
        expect(reply.status, String(bad)).toBe(400);
        expect(reply.body?.code).toBe('INVALID_BATCH');
      }
      const stale = await release(batch.id, 'f'.repeat(64));
      expect(stale.status).toBe(409);
      expect(stale.body?.code).toBe('BATCH_CHANGED');
      expect(await reviewOf(batch.sample[0]!.ean)).toBeUndefined();
    });
  });

  describe('releasing', () => {
    it('approves every product in its own transaction as decided_via BATCH, with an audit event carrying rule_id and sample_ids', async () => {
      const { eans, batch } = await readyBatch(12);
      const reply = await release(batch.id, batch.eligibilityHash, BIA);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        id: batch.id,
        state: 'RELEASED',
        approved: 12,
        skipped: [],
        releasedBy: 'bia@x.com',
      });
      const sampleIds = batch.sample.map((item) => item.ean).sort();
      for (const ean of eans) {
        expect(await reviewOf(ean)).toEqual({ status: 'APPROVED', decided_via: 'BATCH', batch_id: batch.id });
        const events = await rows(
          `SELECT event_type, before_value, after_value, actor, actor_id, rule_id, sample_ids, run_id
           FROM ${A}.audit_event WHERE product_ean = $1 AND event_type = 'REVIEW_UPDATED'`,
          [ean]
        );
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          after_value: 'APPROVED',
          actor: 'bia@x.com',
          actor_id: 'u-bia',
          rule_id: `batch:${batch.id}@1`,
          run_id: 'run-1',
        });
        expect([...(events[0]!.sample_ids as string[])].sort()).toEqual(sampleIds);
      }
      const stored = await rows(`SELECT state, released_by, released_at FROM ${A}.batch_approval WHERE id = $1`, [
        batch.id,
      ]);
      expect(stored[0]).toMatchObject({ state: 'RELEASED', released_by: 'bia@x.com' });
      expect(stored[0]?.released_at).toBeTruthy();
      const decided = await rows(
        `SELECT COUNT(*)::int AS n FROM ${A}.batch_approval_item WHERE batch_id = $1 AND decided_event_id IS NOT NULL`,
        [batch.id]
      );
      expect(decided[0]?.n).toBe(12);
      expect((await read(batch.id)).body?.batch).toMatchObject({
        state: 'RELEASED',
        locked: false,
        releasedBy: 'bia@x.com',
      });
    });

    it('is idempotent: a second release answers the same and writes nothing again', async () => {
      const { eans, batch } = await readyBatch(8);
      const first = await release(batch.id, batch.eligibilityHash);
      const second = await release(batch.id, batch.eligibilityHash);
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ state: 'RELEASED', approved: 8, alreadyReleased: true });
      expect(first.body?.alreadyReleased).toBeUndefined();
      const events = await rows(
        `SELECT COUNT(*)::int AS n FROM ${A}.audit_event WHERE product_ean = ANY ($1) AND event_type = 'REVIEW_UPDATED'`,
        [eans]
      );
      expect(events[0]?.n).toBe(8);
    });

    it('survives two releases at once: each product is approved and audited exactly once', async () => {
      const { eans, batch } = await readyBatch(12);
      const [one, two] = await Promise.all([
        release(batch.id, batch.eligibilityHash),
        release(batch.id, batch.eligibilityHash, BIA),
      ]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect([one.body?.alreadyReleased, two.body?.alreadyReleased].filter(Boolean)).toHaveLength(1);
      const events = await rows(
        `SELECT COUNT(*)::int AS n FROM ${A}.audit_event WHERE product_ean = ANY ($1) AND event_type = 'REVIEW_UPDATED'`,
        [eans]
      );
      expect(events[0]?.n).toBe(12);
    });

    it('leaves the decision on the run it was made on, so the workflow holds it as APPROVED', async () => {
      const { eans, batch } = await readyBatch(6);
      await release(batch.id, batch.eligibilityHash);
      const decided = await rows(`SELECT status, run_id FROM ${A}.product_review WHERE product_ean = ANY ($1)`, [eans]);
      expect(decided).toHaveLength(6);
      expect(decided.every((row) => row.status === 'APPROVED' && row.run_id === 'run-1')).toBe(true);
    });

    it('cancelled, a batch can no longer be released; cancelling twice is harmless', async () => {
      const { batch } = await readyBatch(8);
      expect((await cancel(batch.id)).status).toBe(200);
      expect((await cancel(batch.id)).body?.batch?.state).toBe('CANCELLED');
      const late = await release(batch.id, batch.eligibilityHash);
      expect(late.status).toBe(409);
      expect(late.body?.code).toBe('BATCH_CLOSED');
      expect(await reviewOf(batch.sample[0]!.ean)).toBeUndefined();
    });
  });

  describe('BATCH_CHANGED and SAMPLE_TOO_SMALL', () => {
    it('lists the products that dropped out, approves none, and lets the rest go after the person confirms the new list', async () => {
      const { eans, batch } = await readyBatch(12);
      const sampled = new Set(batch.sample.map((item) => item.ean));
      const outside = eans.find((ean) => !sampled.has(ean))!;
      expect((await edit(outside)).status).toBeLessThan(300); // a reviewer works on it meanwhile
      const changed = await release(batch.id, batch.eligibilityHash);
      expect(changed.status).toBe(409);
      expect(changed.body?.code).toBe('BATCH_CHANGED');
      expect(changed.body?.dropped).toEqual([{ ean: outside, reason: 'NOT_AWAITING_REVIEW' }]);
      expect(typeof changed.body?.conflict?.latestEventId).toBe('string');
      expect(changed.body?.eligibilityHash).toMatch(/^[0-9a-f]{64}$/);
      expect(changed.body?.eligibilityHash).not.toBe(batch.eligibilityHash);
      for (const ean of eans) expect(await reviewOf(ean), ean).toBeUndefined();

      const retried = await release(batch.id, changed.body!.eligibilityHash);
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ approved: 11, state: 'RELEASED' });
      expect(await reviewOf(outside)).toBeUndefined(); // it stays in the queue, untouched by the batch
      expect((await reviewOf(eans.find((ean) => ean !== outside)!))?.decided_via).toBe('BATCH');
    });

    it('answers SAMPLE_TOO_SMALL when the products that dropped out leave the sample under the minimum', async () => {
      const { batch } = await readyBatch(6); // 6 products: sample of 5, one outside it
      const sampledEdit = batch.sample[0]!.ean;
      expect((await edit(sampledEdit)).status).toBeLessThan(300);
      const reply = await release(batch.id, batch.eligibilityHash);
      expect(reply.status).toBe(409);
      expect(reply.body?.code).toBe('SAMPLE_TOO_SMALL');
      expect(reply.body?.dropped).toEqual([{ ean: sampledEdit, reason: 'NOT_AWAITING_REVIEW' }]);
      for (const item of batch.sample) expect(await reviewOf(item.ean)).toBeUndefined();
      // not a way around the guard: confirming again does not release it
      const again = await release(batch.id, reply.body!.eligibilityHash);
      expect(again.status).toBe(409);
      expect(again.body?.code).toBe('SAMPLE_TOO_SMALL');
    });

    it('guards each product again at release: a blocker that appeared after the draw keeps it out', async () => {
      const { eans, batch } = await readyBatch(12);
      const sampled = new Set(batch.sample.map((item) => item.ean));
      const victim = eans.find((ean) => !sampled.has(ean))!;
      // the result changes under the batch (a new run): the old decision would not hold for it
      await pool.query(`UPDATE ${R}.product_enrichment SET run_id = 'run-2' WHERE ean = $1`, [victim]);
      const changed = await release(batch.id, batch.eligibilityHash);
      expect(changed.status).toBe(409);
      expect(changed.body?.dropped?.map((d) => d.ean)).toEqual([victim]);
      expect(await reviewOf(victim)).toBeUndefined();
    });
  });

  describe('a release is all or nothing', () => {
    const waitingLocks = async () =>
      Number(
        (await pool.query(`SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted = FALSE`))
          .rows[0]?.n ?? 0
      );
    const waitFor = async (condition: () => Promise<boolean>, description: string) => {
      const deadline = Date.now() + 5000;
      while (!(await condition())) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    };
    /** Holds the lock of a product, runs `first` (it queues on it), then the release behind it, then lets go. */
    async function raceOn(victim: string, first: () => Promise<Reply>, hash: string, batchId: string) {
      const key = `${schemas.app.name}.review:${victim}`;
      const holder = await pool.connect();
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      try {
        const winner = first();
        const before = await waitingLocks();
        await waitFor(async () => (await waitingLocks()) >= Math.max(before, 1), 'the first writer to queue');
        const releasing = release(batchId, hash);
        await waitFor(async () => (await waitingLocks()) >= 2, 'the release to queue behind it');
        await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
        return { winner: await winner, released: await releasing };
      } finally {
        await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => undefined);
        holder.release();
      }
    }
    const approvedByBatch = async (eans: string[]) =>
      Number(
        (
          await pool.query(
            `SELECT COUNT(*)::int AS n FROM ${A}.product_review WHERE product_ean = ANY ($1) AND decided_via = 'BATCH'`,
            [eans]
          )
        ).rows[0]?.n
      );

    it('approves nothing when an edit queued first wins the product lock during the release', async () => {
      const { eans, batch } = await readyBatch(12);
      // outside the sample: a sample product leaving is SAMPLE_TOO_SMALL, tested apart
      const victim = eans.filter((ean) => !batch.sample.some((item) => item.ean === ean)).reverse()[0]!;
      const { winner, released } = await raceOn(victim, () => edit(victim), batch.eligibilityHash, batch.id);
      expect(winner.status).toBeLessThan(300);
      expect(released.status).toBe(409);
      expect(released.body?.code).toBe('BATCH_CHANGED');
      expect(released.body?.dropped).toContainEqual({ ean: victim, reason: 'NOT_AWAITING_REVIEW' });
      expect(await approvedByBatch(eans)).toBe(0);
      for (const ean of eans) expect(await reviewOf(ean), ean).toBeUndefined();
      expect((await read(batch.id)).body?.batch?.state).toBe('SAMPLING');
    }, 20_000);

    it('approves nothing when a single approval queued first wins the product lock during the release', async () => {
      const { eans, batch } = await readyBatch(12);
      // outside the sample: a sample product leaving is SAMPLE_TOO_SMALL, tested apart
      const victim = eans.filter((ean) => !batch.sample.some((item) => item.ean === ean)).reverse()[0]!;
      const { winner, released } = await raceOn(
        victim,
        () =>
          call(
            'put',
            '/api/products/:ean/review',
            { ean: victim },
            { headers: BIA, body: { status: 'APPROVED', runId: 'run-1', basedOnEventId: null } }
          ),
        batch.eligibilityHash,
        batch.id
      );
      expect(winner.status).toBe(200);
      expect(released.status).toBe(409);
      expect(released.body?.code).toBe('BATCH_CHANGED');
      expect(released.body?.dropped).toContainEqual({ ean: victim, reason: 'NOT_AWAITING_REVIEW' });
      expect(await approvedByBatch(eans)).toBe(0);
      expect(await reviewOf(victim)).toMatchObject({ status: 'APPROVED', decided_via: 'MANUAL', batch_id: null });
    }, 20_000);

    it('after the confirmation of the new list, releases the rest, each with the audit of a single approval', async () => {
      const { eans, batch } = await readyBatch(12);
      const victim = eans.find((ean) => !batch.sample.some((item) => item.ean === ean))!;
      const { released } = await raceOn(victim, () => edit(victim), batch.eligibilityHash, batch.id);
      const retried = await release(batch.id, released.body!.eligibilityHash as string);
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ approved: 11, skipped: [] });
      const events = await rows(
        `SELECT product_ean, event_type, field_key, before_value, after_value, actor, actor_id FROM ${A}.audit_event
         WHERE product_ean = ANY ($1) AND event_type = 'REVIEW_UPDATED'`,
        [eans]
      );
      expect(events).toHaveLength(11);
      for (const event of events) {
        expect(event).toMatchObject({ field_key: 'review.status', after_value: 'APPROVED', actor: 'rita@x.com' });
      }
    }, 20_000);
  });

  describe('images are read for the current run, as the single approval reads them', () => {
    beforeAll(() => registerImageFactsProvider((client, given, ean, run) => readImageFacts(client, given, ean, run)));
    afterAll(() => registerImageFactsProvider(undefined));

    it('leaves out a product whose only image set belongs to an older run, and the single approval agrees', async () => {
      const category = newCategory();
      const old = await product({
        category,
        image: { consistency: 95, verdicts: ['GOOD', 'GOOD'], confirmed: true, run: 'run-0' },
      });
      const fine = await product({ category });
      const reply = await eligibility(category);
      expect(reply.body).toMatchObject({ eligible: 1, scanned: 2 });
      expect(Object.fromEntries(reply.body!.notEligible!.map((r) => [r.reason, r.count]))).toEqual({
        IMAGES_NOT_READY: 1,
      });
      const single = await call(
        'put',
        '/api/products/:ean/review',
        { ean: old },
        { headers: RITA, body: { status: 'APPROVED', runId: 'run-1', basedOnEventId: null } }
      );
      expect(single.status).toBe(409);
      expect(single.body?.code).toBe('BLOCKED');
      const batch = (await create(category)).body!.batch!;
      expect(batch.size).toBe(1);
      expect(batch.sample.map((item) => item.ean)).toEqual([fine]);
    });

    it('takes a set confirmed for the current run and leaves out one confirmed for an older run, whatever the images say', async () => {
      const category = newCategory();
      await product({ category, image: { consistency: 95, verdicts: ['GOOD'], confirmed: true } });
      await product({ category, image: { consistency: 95, verdicts: ['GOOD'], confirmed: false } });
      await product({ category, image: { consistency: 95, verdicts: ['GOOD'], confirmed: true, run: 'run-0' } });
      const reply = await eligibility(category);
      expect(reply.body?.eligible).toBe(1);
      expect(Object.fromEntries(reply.body!.notEligible!.map((r) => [r.reason, r.count]))).toEqual({
        IMAGES_NOT_READY: 2,
      });
    });
  });

  describe('the three public paths agree on images: approval, review bundle and batch eligibility', () => {
    beforeAll(async () => {
      // the image routes register the image facts the review and the batch read, as the server does at start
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
      await setupImageRoutes(
        appkit as never,
        {
          files: { read: async () => undefined },
          manualEvidence: { root: '/Volumes/main/brickfill/manual_evidence', volume: () => ({}) } as never,
          job: { jobId: undefined, runner: { run: async () => ({ state: 'RUNNING' }) } },
        } as never
      );
      routes = [...routes, ...recorded];
    });
    afterAll(() => registerImageFactsProvider(undefined));

    type Picture = 'selected' | 'candidate' | 'rejected';
    interface Case {
      name: string;
      required: boolean;
      minimum: number;
      pictures: Picture[] | null; // null: images were never collected for the product
      confirmed?: boolean;
      blocked: boolean;
    }
    const cases: Case[] = [
      { name: 'required off, zero images', required: false, minimum: 1, pictures: null, blocked: false },
      { name: 'required on, never collected', required: true, minimum: 1, pictures: null, blocked: true },
      {
        name: 'required on, all rejected',
        required: true,
        minimum: 1,
        pictures: ['rejected', 'rejected'],
        confirmed: true,
        blocked: true,
      },
      {
        name: 'required on, none selected',
        required: true,
        minimum: 1,
        pictures: ['candidate', 'candidate'],
        confirmed: true,
        blocked: true,
      },
      {
        name: 'required on, fewer than the minimum',
        required: true,
        minimum: 2,
        pictures: ['selected', 'candidate'],
        confirmed: true,
        blocked: true,
      },
      {
        name: 'required on, enough selected and confirmed',
        required: true,
        minimum: 2,
        pictures: ['selected', 'selected'],
        confirmed: true,
        blocked: false,
      },
    ];

    async function seed(category: string, item: Case) {
      const ean = await product({ category });
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', $1, $2::jsonb, 't', 't')`,
        [category, JSON.stringify({ images_required: item.required, images_min_images: item.minimum })]
      );
      if (item.pictures) {
        const selected = item.pictures.filter((picture) => picture === 'selected').length;
        await pool.query(
          `INSERT INTO ${R}.product_image_set (ean, run_id, consistency_score, selected_count) VALUES ($1, 'run-1', 90, $2)`,
          [ean, selected]
        );
        let position = 0;
        for (const [index, picture] of item.pictures.entries()) {
          const chosen = picture === 'selected';
          if (chosen) position += 1;
          await pool.query(
            `INSERT INTO ${R}.product_image
               (ean, image_id, origin, last_seen_run_id, status, verdict, proposed_selected, proposed_position, normalized_path)
             VALUES ($1, $2, 'SCRAPED', 'run-1', $3, $4, $5, $6, 'images/x/normalized.jpg')`,
            [
              ean,
              `${index}`.padStart(32, 'a'),
              picture === 'rejected' ? 'AUTO_REJECTED' : 'NORMALIZED',
              picture === 'rejected' ? 'POOR' : 'GOOD',
              chosen,
              chosen ? position : null,
            ]
          );
        }
      }
      if (item.confirmed) {
        await pool.query(
          `INSERT INTO ${A}.image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id)
           VALUES ($1, 'run-1', 't', NOW(), 0)`,
          [ean]
        );
      }
      return ean;
    }

    it.each(cases)('$name', async (item) => {
      const category = newCategory();
      const ean = await seed(category, item);
      const below = (codes: string[]) => codes.includes('IMAGES_BELOW_MINIMUM');

      // 1. the review bundle (GET /api/products/:ean/review)
      const bundle = await call('get', '/api/products/:ean/review', { ean });
      expect(bundle.status).toBe(200);
      const bundleCodes = ((bundle.body as { blockers?: { code: string }[] }).blockers ?? []).map((b) => b.code);
      const imageCodes = bundleCodes.filter((code) => code.startsWith('IMAGE') || code === 'RIGHTS_NOT_CLEARED');

      // 2. the batch eligibility of the product's category (GET /api/review/batch/eligibility)
      const eligible = await eligibility(category);
      expect(eligible.status).toBe(200);
      const reasons = Object.fromEntries((eligible.body!.notEligible ?? []).map((row) => [row.reason, row.count]));

      // 3. the approval (PUT /api/products/:ean/review APPROVED)
      const approval = await call(
        'put',
        '/api/products/:ean/review',
        { ean },
        {
          body: {
            status: 'APPROVED',
            runId: 'run-1',
            basedOnEventId: (bundle.body as { lastEventId?: string | null }).lastEventId ?? null,
          },
        }
      );
      const approvalCodes = ((approval.body as { blockers?: { code: string }[] }).blockers ?? []).map((b) => b.code);

      if (item.blocked) {
        expect(imageCodes, 'bundle').toEqual(['IMAGES_BELOW_MINIMUM']);
        expect([approval.status, approval.body?.code], 'approval').toEqual([409, 'BLOCKED']);
        expect(
          approvalCodes.filter((code) => code.startsWith('IMAGE')),
          'approval'
        ).toEqual(['IMAGES_BELOW_MINIMUM']);
        // the batch has no per-code reasons: an image blocker of the single approval is IMAGES_NOT_READY there
        expect(eligible.body, 'eligibility').toMatchObject({ eligible: 0, scanned: 1 });
        expect(reasons, 'eligibility').toEqual({ IMAGES_NOT_READY: 1 });
      } else {
        expect(bundleCodes, 'bundle').toEqual([]);
        expect(below(approvalCodes), 'approval').toBe(false);
        expect(approval.status, 'approval').toBe(200);
        expect(eligible.body, 'eligibility').toMatchObject({ eligible: 1, scanned: 1 });
        expect(reasons, 'eligibility').toEqual({});
      }
    });
  });

  describe('lock ordering', () => {
    /** 40 untouched products, made in a few statements. */
    async function bulk(category: string, count: number) {
      const eans = Array.from({ length: count }, () => newEan());
      await pool.query(
        `INSERT INTO ${V}.products (gtin, product_id, title, brand, category_id, category, subcategory_id, subcategory, is_active)
         SELECT e, e, 'Product ' || e, 'Acme', $2, $2, 'sub-' || (1 + (row_number() OVER ()) % 3), 'Sub', TRUE
         FROM unnest($1::text[]) e`,
        [eans, category]
      );
      await pool.query(
        `INSERT INTO ${R}.product_enrichment
           (ean, run_id, status, result_json, created_at, generated_title, category_id, category, subcategory_id, content_profile)
         SELECT p.gtin, 'run-1', 'OK', '{}', NOW() AT TIME ZONE 'UTC', p.title, $2, $2, p.subcategory_id, 'default'
         FROM ${V}.products p WHERE p.gtin = ANY ($1)`,
        [eans, category]
      );
      await pool.query(
        `INSERT INTO ${R}.product_attribute
           (run_id, ean, row_id, attribute_code, attribute_name, attribute_value, required, applicable, confidence, evidence_urls_json)
         SELECT 'run-1', e, r.n, r.code, r.code, r.value, TRUE, TRUE, 0.9, '["https://example.com/spec"]'
         FROM unnest($1::text[]) e, (VALUES (1, 'weight', '1 kg'), (2, 'color', 'red')) AS r(n, code, value)`,
        [eans]
      );
      return eans;
    }
    // a small seeded generator: a failing interleaving can be replayed from its number
    const random = (seed: number) => () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const within = <T>(promise: Promise<T>, ms: number, what: string) =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`deadlock? ${what} did not finish`)), ms)),
      ]);

    it('never deadlocks and never leaves a partial release: 100 interleavings of a 40-product batch with single approvals and edits', async () => {
      let released = 0;
      let refused = 0;
      for (let round = 1; round <= 100; round += 1) {
        const rnd = random(round);
        const category = newCategory();
        const eans = await bulk(category, 40);
        const batch = (await create(category)).body!.batch!;
        expect(batch.size).toBe(40);
        for (const item of batch.sample) await verdict(batch.id, item.ean, { verdict: 'PASS' });
        const touched = eans.filter(() => rnd() < 0.08).slice(0, 4);
        const writers = touched.map(async (ean, index) => {
          await sleep(Math.floor(rnd() * 40));
          return index % 2 === 0
            ? call(
                'put',
                '/api/products/:ean/review',
                { ean },
                { headers: BIA, body: { status: 'APPROVED', runId: 'run-1', basedOnEventId: null } }
              )
            : edit(ean);
        });
        const releasing = (async () => {
          await sleep(Math.floor(rnd() * 40));
          return release(batch.id, batch.eligibilityHash);
        })();
        const [outcome, ...others] = await within(Promise.all([releasing, ...writers]), 30_000, `round ${round}`);
        for (const other of others) expect([200, 201, 409], `round ${round}`).toContain(other.status);
        expect([200, 409], `round ${round}`).toContain(outcome.status);
        const byBatch = await approvedByBatchOf(eans);
        if (outcome.status === 200) {
          released += 1;
          expect(byBatch, `round ${round}`).toBe(40);
          expect(outcome.body).toMatchObject({ approved: 40, skipped: [] });
          const audits = await rows(
            `SELECT COUNT(*)::int AS n FROM ${A}.audit_event WHERE product_ean = ANY ($1) AND event_type = 'REVIEW_UPDATED' AND rule_id = $2`,
            [eans, `batch:${batch.id}@1`]
          );
          expect(audits[0]?.n, `round ${round}`).toBe(40);
        } else {
          refused += 1;
          expect(byBatch, `round ${round}: a refused release approved something`).toBe(0);
          expect(['BATCH_CHANGED', 'SAMPLE_TOO_SMALL']).toContain(outcome.body?.code);
          const dropped = (outcome.body?.dropped ?? []).map((d) => d.ean);
          expect(dropped.length, `round ${round}`).toBeGreaterThan(0);
          for (const ean of dropped) expect(touched, `round ${round}`).toContain(ean);
        }
      }
      // both outcomes happened: the test exercised the race, not only the quiet path
      expect(released).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    }, 600_000);

    const approvedByBatchOf = async (eans: string[]) =>
      Number(
        (
          await pool.query(
            `SELECT COUNT(*)::int AS n FROM ${A}.product_review WHERE product_ean = ANY ($1) AND decided_via = 'BATCH'`,
            [eans]
          )
        ).rows[0]?.n
      );

    it('releases a batch of the maximum size (200) in one go, and says how long it took', async () => {
      const category = newCategory();
      const eans = await bulk(category, 200);
      const batch = (await create(category)).body!.batch!;
      expect(batch.size).toBe(200);
      for (const item of batch.sample) await verdict(batch.id, item.ean, { verdict: 'PASS' });
      const started = Date.now();
      const reply = await within(release(batch.id, batch.eligibilityHash), 60_000, 'the release of 200');
      const took = Date.now() - started;
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ approved: 200 });
      expect(await approvedByBatchOf(eans)).toBe(200);
      console.info(`release of 200 products took ${took} ms`);
      expect(took).toBeLessThan(30_000);
    }, 120_000);
  });

  describe('hostile and malformed input', () => {
    it('answers 400 INVALID_BATCH to a malformed batch id, never a 500', async () => {
      const hash = 'a'.repeat(64);
      for (const id of ['nope', '1', "x'; DROP TABLE a;--", 'a'.repeat(500), '00000000-0000-0000-0000-00000000000G']) {
        for (const reply of [
          await read(id),
          await cancel(id),
          await release(id, hash),
          await verdict(id, '7890000000000', { verdict: 'PASS' }),
        ]) {
          expect(reply.status, id).toBe(400);
          expect(reply.body?.code).toBe('INVALID_BATCH');
        }
      }
    });

    it('answers 404 to a well-formed batch id that does not exist', async () => {
      const id = '00000000-0000-4000-8000-000000000000';
      const hash = 'a'.repeat(64);
      for (const reply of [
        await read(id),
        await cancel(id),
        await release(id, hash),
        await verdict(id, '7890000000000', { verdict: 'PASS' }),
      ]) {
        expect(reply.status).toBe(404);
        expect(reply.body?.code).toBe('BATCH_NOT_FOUND');
      }
    });

    it('answers 400 to a malformed eligibility hash on an existing batch', async () => {
      const { batch } = await readyBatch(6);
      for (const eligibilityHash of [
        'x',
        'not-a-hash',
        'g'.repeat(64),
        'a'.repeat(65),
        'A'.repeat(64),
        ' '.repeat(64),
      ]) {
        const reply = await release(batch.id, eligibilityHash);
        expect(reply.status, eligibilityHash).toBe(400);
        expect(reply.body?.code).toBe('INVALID_BATCH');
      }
    });

    it('answers 400 to a malformed GTIN on a verdict', async () => {
      const { batch } = await readyBatch(6);
      for (const ean of ['x', '12', "7';--", '7'.repeat(50)]) {
        const reply = await verdict(batch.id, ean, { verdict: 'PASS' });
        expect(reply.status, ean).toBe(400);
        expect(reply.body?.code).toBe('INVALID_EAN');
      }
    });

    it('ignores nothing silently: a non-object body is refused', async () => {
      const category = newCategory();
      await many(category, 6);
      for (const body of [null, 'x', 5, [], [{ categoryId: category }]]) {
        const reply = await call('post', '/api/review/batch', {}, { body });
        expect(reply.status, JSON.stringify(body)).toBe(400);
      }
    });
  });
});
