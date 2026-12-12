import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { runMigrations } from '../db/migrate';
import { setupCatalogRoutes } from '../routes/catalog-routes';
import { setupBatchRoutes } from '../routes/batch-routes';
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
    image?: { consistency: number; verdicts: string[]; confirmed?: boolean };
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
      await pool.query(
        `INSERT INTO ${R}.product_image_set (ean, run_id, consistency_score, selected_count) VALUES ($1, 'run-1', $2, $3)`,
        [ean, options.image.consistency, options.image.verdicts.length]
      );
      let position = 0;
      for (const verdict of options.image.verdicts) {
        position += 1;
        await pool.query(
          `INSERT INTO ${R}.product_image
             (ean, image_id, origin, last_seen_run_id, status, verdict, proposed_selected, proposed_position)
           VALUES ($1, $2, 'SCRAPED', 'run-1', 'NORMALIZED', $3, TRUE, $4)`,
          [ean, `img-${position}`, verdict, position]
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
         ('ana@x.com', '{ADMIN}', 't')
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

    it('needs the review.batch capability: a reviewer only while the setting is on, an administrator always', async () => {
      batchEnabledFlag = false;
      try {
        expect((await eligibility(newCategory(), RITA)).status).toBe(403);
        expect((await eligibility(newCategory(), RITA)).body?.code).toBe('FORBIDDEN');
        expect((await eligibility(newCategory(), ANA)).status).toBe(200);
      } finally {
        batchEnabledFlag = true;
      }
      expect((await eligibility(newCategory(), RITA)).status).toBe(200);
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
      const withGoodImages = await product({ category, image: { consistency: 90, verdicts: ['GOOD', 'GOOD'] } });
      const reply = await eligibility(category);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        categoryId: category,
        eligible: 8,
        scanned: 15,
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
        IMAGES_NOT_READY: 2,
      });
      expect(eligible.length + 1).toBe(8);
      expect(withGoodImages).toBeTruthy();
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

  describe('hostile and malformed input', () => {
    it('answers 404 to an unknown or malformed batch id, never a 500', async () => {
      for (const id of ['nope', '1', "x'; DROP TABLE a;--", '00000000-0000-0000-0000-000000000000', 'a'.repeat(500)]) {
        for (const reply of [
          await read(id),
          await cancel(id),
          await release(id, 'h'),
          await verdict(id, '7890000000000', { verdict: 'PASS' }),
        ]) {
          expect(reply.status, id).toBe(404);
          expect(reply.body?.code).toBe('BATCH_NOT_FOUND');
        }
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
