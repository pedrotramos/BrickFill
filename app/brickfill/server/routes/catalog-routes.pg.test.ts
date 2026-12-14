import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { runMigrations } from '../db/migrate';
import { manualScreenshotPath } from '../manual-evidence';
import { manualEvidenceStore, setupCatalogRoutes } from './catalog-routes';
import { runRoute, type RouteReply } from './route-harness';

/**
 * The catalog routes (review state, review decision, edits, evidence), called at route level on a real Postgres: the
 * first route tests of the repository, written before the file was split (BE-9 step 1) so the split cannot change what
 * they pin. Runs when BRICKFILL_TEST_PG=1 with discrete BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD (a
 * throwaway database; never a URL). Skipped without the flag.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');
const fixtureSql = join(process.cwd(), '..', '..', 'scripts', 'dev-fixtures', 'sql');

const as = (email: string, id: string) => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const RITA = as('rita@x.com', 'u-rita');
const ANA = as('ana@x.com', 'u-ana');
type State = {
  review: Record<string, unknown> | null;
  overrides: Record<string, unknown>[];
  events: { event_type: string }[];
  evidence: unknown[];
  lastEventId: string | null;
};
const ROOT = '/Volumes/main/brickfill/manual_evidence';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('pixels')]);

describe.skipIf(!enabled)('catalog routes on Postgres', () => {
  const tag = `bfc_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  const R = schemas.results.sql;
  let pool: pg.Pool;
  let routes: { method: string; path: string; handlers: never[] }[];
  const stored = new Set<string>();
  const envBefore = { app: process.env.LAKEBASE_APP_SCHEMA, results: process.env.LAKEBASE_RESULTS_SCHEMA };
  let counter = 0;

  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const newEan = () => `7${String(Date.now() % 1e6).padStart(6, '0')}${String(++counter).padStart(6, '0')}`;

  /** A product with a result (run `run-1`) and attributes `color`, `weight`. */
  async function product(options: { runId?: string; hasContent?: boolean } = {}) {
    const ean = newEan();
    const runId = options.runId ?? 'run-1';
    await pool.query(
      `INSERT INTO ${R}.product_enrichment (ean, run_id, status, result_json, created_at)
       VALUES ($1, $2, 'OK', $3, NOW() AT TIME ZONE 'UTC')`,
      [ean, runId, options.hasContent === false ? null : '{}']
    );
    for (const [row, code] of [
      [1, 'color'],
      [2, 'weight'],
    ] as const) {
      await pool.query(
        `INSERT INTO ${R}.product_attribute (run_id, ean, row_id, attribute_code, attribute_name, attribute_value)
         VALUES ($1, $2, $3, $4, $4, 'x')`,
        [runId, ean, row, code]
      );
    }
    return ean;
  }

  async function call(
    method: string,
    path: string,
    params: Record<string, string>,
    options: { headers?: Record<string, string>; body?: unknown; bytes?: Buffer } = {}
  ): Promise<RouteReply> {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return runRoute(route.handlers, {
      headers: options.headers ?? RITA,
      body: options.body,
      bytes: options.bytes,
      params,
    });
  }
  const reviewState = (ean: string) => call('get', '/api/products/:ean/review-state', { ean });
  const putReview = (ean: string, body: unknown, headers: Record<string, string> = RITA) =>
    call('put', '/api/products/:ean/review', { ean }, { body, headers });
  const evidenceBody = { sourceUrl: 'https://example.com/spec', excerpt: 'Color: black' };
  const override = (ean: string, body: Record<string, unknown> = {}) =>
    call(
      'post',
      '/api/products/:ean/attribute-overrides',
      { ean },
      {
        body: {
          attributeCode: 'color',
          attributeName: 'Color',
          value: 'blue',
          reason: 'the spec sheet says blue',
          evidence: evidenceBody,
          ...body,
        },
      }
    );
  const eventTypes = async (ean: string) =>
    (await rows(`SELECT event_type FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id`, [ean])).map(
      (row) => row.event_type
    );
  const statusOf = async (ean: string) =>
    (await rows(`SELECT status FROM ${A}.product_review WHERE product_ean = $1`, [ean]))[0]?.status;

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 6,
    });
    await runMigrations(pool, { directory: migrationsDir, schemas });
    // the results schema as the enrichment job's load step creates it
    for (const file of ['serving_baseline.sql', 'results_baseline.sql']) {
      await pool.query(
        readFileSync(join(fixtureSql, file), 'utf8')
          .replace(/\{\{results\}\}/g, R)
          .replace(/\{\{serving\}\}/g, schemas.serving.sql)
          .replace(/\{\{app\}\}/g, A)
      );
    }
    process.env.LAKEBASE_APP_SCHEMA = schemas.app.name;
    process.env.LAKEBASE_RESULTS_SCHEMA = schemas.results.name;
    installAuthz(
      createAuthz({
        db: pool,
        schema: A,
        env: { LAKEBASE_APP_SCHEMA: schemas.app.name, APP_ADMINS: 'ana@x.com', TIMEZONE_ID: 'UTC' },
      })
    );
    const recorded: typeof routes = [];
    const app = Object.fromEntries(
      ['get', 'post', 'put', 'delete'].map((method) => [
        method,
        (path: string, ...handlers: never[]) => void recorded.push({ method, path, handlers }),
      ])
    );
    const volume = {
      exists: async (path: string) => stored.has(path),
      upload: async (path: string) => void stored.add(path),
    };
    await setupCatalogRoutes(
      {
        lakebase: { query: (t: string, p?: unknown[]) => pool.query(t, p), pool },
        server: { extend: (fn) => fn(app as never) },
      },
      { ...manualEvidenceStore({ files: () => volume }, ROOT) }
    );
    routes = recorded;
  });
  afterAll(async () => {
    process.env.LAKEBASE_APP_SCHEMA = envBefore.app;
    process.env.LAKEBASE_RESULTS_SCHEMA = envBefore.results;
    if (envBefore.app === undefined) delete process.env.LAKEBASE_APP_SCHEMA;
    if (envBefore.results === undefined) delete process.env.LAKEBASE_RESULTS_SCHEMA;
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${R}, ${schemas.serving.sql} CASCADE`);
    await pool.end();
  });
  beforeEach(() => stored.clear());

  describe('GET /api/products/:ean/review-state', () => {
    it('answers 400 INVALID_EAN for a malformed GTIN', async () => {
      const reply = await reviewState('12ab');
      expect(reply.status).toBe(400);
      expect(reply.body?.code).toBe('INVALID_EAN');
    });

    it('is empty for a product that nobody touched, and shows the run it would be decided on', async () => {
      const ean = await product();
      const reply = await reviewState(ean);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        review: null,
        overrides: [],
        events: [],
        evidence: [],
        currentRunId: 'run-1',
        lastEventId: null,
        currentUser: 'rita@x.com',
      });
    });

    it('shows the decision, the active edit with its evidence and the trail, and flags a decision on an older run', async () => {
      const ean = await product();
      await override(ean);
      const state = (await reviewState(ean)).body as State;
      expect(state.overrides).toHaveLength(1);
      expect(state.overrides[0]).toMatchObject({ attribute_code: 'color', value: 'blue' });
      expect(state.evidence).toHaveLength(1);
      expect(state.events.map((e) => e.event_type)).toEqual(['ATTRIBUTE_OVERRIDDEN']);
      expect(state.lastEventId).toMatch(/^\d+$/);
      await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: state.lastEventId });
      expect(((await reviewState(ean)).body as State).review).toMatchObject({
        status: 'APPROVED',
        applies: true,
        run_id: 'run-1',
      });
      await pool.query(`UPDATE ${R}.product_enrichment SET run_id = 'run-2' WHERE ean = $1`, [ean]);
      expect(((await reviewState(ean)).body as State).review).toMatchObject({ applies: false });
    });
  });

  describe('PUT /api/products/:ean/review', () => {
    it('answers 400 INVALID_REVIEW for a malformed GTIN, an unknown status or a too long note', async () => {
      const ean = await product();
      for (const [target, body] of [
        ['12ab', { status: 'APPROVED' }],
        [ean, { status: 'DONE' }],
        [ean, { status: 'APPROVED', notes: 'x'.repeat(4001) }],
        [ean, undefined],
      ] as const) {
        const reply = await putReview(target, body);
        expect(reply.status, JSON.stringify(body)).toBe(400);
        expect(reply.body?.code).toBe('INVALID_REVIEW');
      }
    });

    it('refuses a request without an identified user, before saving anything', async () => {
      const ean = await product();
      const reply = await putReview(ean, { status: 'IN_REVIEW' }, {});
      expect([reply.status, reply.body?.code]).toEqual([401, 'UNIDENTIFIED_USER']);
      expect(await statusOf(ean)).toBeUndefined();
    });

    it('refuses a person without the review.decide capability', async () => {
      const ean = await product();
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('req@x.com', '{REQUESTER}', 'test')
         ON CONFLICT (email) DO NOTHING`
      );
      const reply = await putReview(ean, { status: 'IN_REVIEW' }, as('req@x.com', 'u-req'));
      expect(reply.status).toBe(403);
      expect(reply.body?.code).toBe('FORBIDDEN');
    });

    it('approves on the run and event the page showed, records who and why, and audits the change', async () => {
      const ean = await product();
      const reply = await putReview(ean, {
        status: 'APPROVED',
        notes: 'looks right',
        runId: 'run-1',
        basedOnEventId: null,
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        product_ean: ean,
        status: 'APPROVED',
        updated_by: 'rita@x.com',
        run_id: 'run-1',
      });
      const [event] = await rows(`SELECT * FROM ${A}.audit_event WHERE product_ean = $1`, [ean]);
      expect(event).toMatchObject({
        event_type: 'REVIEW_UPDATED',
        field_key: 'review.status',
        before_value: null,
        after_value: 'APPROVED',
        reason: 'looks right',
        actor: 'rita@x.com',
        actor_id: 'u-rita',
      });
    });

    it('answers 409 REVIEW_STALE when the run is not the current one, and saves nothing', async () => {
      const ean = await product();
      for (const status of ['APPROVED', 'REJECTED']) {
        const reply = await putReview(ean, {
          status,
          runId: 'run-0',
          basedOnEventId: null,
          reasonCode: 'SOURCE_OUTDATED',
        });
        expect(reply.status).toBe(409);
        expect(reply.body?.code).toBe('REVIEW_STALE');
      }
      expect(await statusOf(ean)).toBeUndefined();
    });

    it('answers 409 REVIEW_STALE when an edit or evidence was saved after the page loaded, with the latest event', async () => {
      const ean = await product();
      await override(ean);
      const reply = await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: null });
      expect(reply.status).toBe(409);
      expect(reply.body?.code).toBe('REVIEW_STALE');
      expect((reply.body?.conflict as { latestEventId: string }).latestEventId).toBe(await lastEvent(ean));
    });

    it('answers 409 NOTHING_TO_APPROVE for a failed enrichment, but lets it be rejected', async () => {
      const ean = await product({ hasContent: false });
      const approve = await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: null });
      expect(approve.status).toBe(409);
      expect(approve.body?.code).toBe('NOTHING_TO_APPROVE');
      expect(
        (
          await putReview(ean, {
            status: 'REJECTED',
            runId: 'run-1',
            basedOnEventId: null,
            reasonCode: 'SOURCE_OUTDATED',
          })
        ).status
      ).toBe(200);
    });

    it('accepts a basedOnEventId as a number or a string', async () => {
      const ean = await product();
      await override(ean);
      const last = ((await reviewState(ean)).body as State).lastEventId as string;
      expect((await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: Number(last) })).status).toBe(
        200
      );
      // the approval is itself an event: the next decision is based on it
      expect(
        (await putReview(ean, { status: 'IN_REVIEW', runId: 'run-1', basedOnEventId: String(await lastEvent(ean)) }))
          .status
      ).toBe(200);
    });

    it('applies the stale check to PENDING and IN_REVIEW too, and tells the page the latest event', async () => {
      const ean = await product();
      await override(ean);
      for (const status of ['PENDING', 'IN_REVIEW']) {
        const reply = await putReview(ean, { status, runId: 'run-1', basedOnEventId: null });
        expect([reply.status, reply.body?.code], status).toEqual([409, 'REVIEW_STALE']);
        expect((reply.body?.conflict as { latestEventId: string }).latestEventId, status).toBe(await lastEvent(ean));
      }
      expect(
        (await putReview(ean, { status: 'PENDING', runId: 'run-other', basedOnEventId: await lastEvent(ean) })).status
      ).toBe(409);
    });

    it("records the previous status as the audit event's before value", async () => {
      const ean = await product();
      await putReview(ean, { status: 'IN_REVIEW', runId: 'run-1', basedOnEventId: null });
      await putReview(ean, {
        status: 'REJECTED',
        runId: 'run-1',
        basedOnEventId: await lastEvent(ean),
        reasonCode: 'SOURCE_OUTDATED',
      });
      const events = await rows(
        `SELECT before_value, after_value FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id`,
        [ean]
      );
      expect(events).toEqual([
        { before_value: null, after_value: 'IN_REVIEW' },
        { before_value: 'IN_REVIEW', after_value: 'REJECTED' },
      ]);
    });
  });

  const lastEvent = async (ean: string) =>
    (await rows(`SELECT MAX(id)::text AS id FROM ${A}.audit_event WHERE product_ean = $1`, [ean]))[0]?.id as string;

  describe('POST /api/products/:ean/attribute-overrides', () => {
    it('answers 400 for a malformed body and for an attribute the product does not have', async () => {
      const ean = await product();
      const bad = await override(ean, { value: '' });
      expect([bad.status, bad.body?.code]).toEqual([400, 'INVALID_ATTRIBUTE_OVERRIDE']);
      const noEvidence = await override(ean, { evidence: {} });
      expect([noEvidence.status, noEvidence.body?.code]).toEqual([400, 'INVALID_ATTRIBUTE_OVERRIDE']);
      const unknown = await override(ean, { attributeCode: 'nope' });
      expect([unknown.status, unknown.body?.code]).toEqual([400, 'INVALID_PRODUCT_OR_ATTRIBUTE']);
    });

    it('answers 400 INVALID_SCREENSHOT for a screenshot this server did not store', async () => {
      const ean = await product();
      const path = manualScreenshotPath(ROOT, ean, 'color', 'a'.repeat(64), 'png');
      const reply = await override(ean, { evidence: { screenshotPath: path } });
      expect([reply.status, reply.body?.code]).toEqual([400, 'INVALID_SCREENSHOT']);
    });

    it('stores the edit with its evidence and an audit event, in one step', async () => {
      const ean = await product();
      const reply = await override(ean);
      expect(reply.status).toBe(201);
      expect(reply.body).toMatchObject({ attribute_code: 'color', value: 'blue', created_by: 'rita@x.com' });
      expect(reply.body?.evidence_id).toBeTruthy();
      const [evidence] = await rows(`SELECT * FROM ${A}.attribute_evidence WHERE product_ean = $1`, [ean]);
      expect(evidence).toMatchObject({ source_url: 'https://example.com/spec', excerpt: 'Color: black', active: true });
      const [event] = await rows(`SELECT * FROM ${A}.audit_event WHERE product_ean = $1`, [ean]);
      expect(event).toMatchObject({
        event_type: 'ATTRIBUTE_OVERRIDDEN',
        field_key: 'attribute.color',
        after_value: 'blue',
      });
    });

    it('accepts a screenshot the server stored', async () => {
      const ean = await product();
      const upload = await call(
        'post',
        '/api/products/:ean/attributes/:attributeCode/evidence-files',
        { ean, attributeCode: 'color' },
        { bytes: PNG }
      );
      expect(upload.status).toBe(201);
      const reply = await override(ean, { evidence: { screenshotPath: upload.body?.path } });
      expect(reply.status).toBe(201);
    });

    it('replaces the active edit (one active per attribute) and records the replaced value', async () => {
      const ean = await product();
      await override(ean, { value: 'blue' });
      await override(ean, { value: 'green' });
      const active = await rows(`SELECT value FROM ${A}.attribute_override WHERE product_ean = $1 AND active`, [ean]);
      expect(active).toEqual([{ value: 'green' }]);
      const last = (
        await rows(
          `SELECT before_value, after_value FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id DESC LIMIT 1`,
          [ean]
        )
      )[0];
      expect(last).toEqual({ before_value: 'blue', after_value: 'green' });
    });

    it('reopens an approval: the decision goes back to IN_REVIEW with an audit event', async () => {
      const ean = await product();
      await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: null });
      await override(ean);
      expect(await statusOf(ean)).toBe('IN_REVIEW');
      expect(await eventTypes(ean)).toEqual(['REVIEW_UPDATED', 'ATTRIBUTE_OVERRIDDEN', 'REVIEW_REOPENED']);
    });

    it('does not touch a decision that is not approved', async () => {
      const ean = await product();
      await putReview(ean, { status: 'REJECTED', runId: 'run-1', basedOnEventId: null, reasonCode: 'SOURCE_OUTDATED' });
      await override(ean);
      expect(await statusOf(ean)).toBe('REJECTED');
    });

    it('lets two simultaneous edits of the same attribute end with exactly one active', async () => {
      const ean = await product();
      const replies = await Promise.all([override(ean, { value: 'a' }), override(ean, { value: 'b' })]);
      expect(replies.every((r) => r.status === 201 || (r.status === 409 && r.body?.code === 'OVERRIDE_CONFLICT'))).toBe(
        true
      );
      expect(
        (await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1 AND active`, [ean])).length
      ).toBe(1);
    });
  });

  describe('DELETE /api/products/:ean/attribute-overrides/:attributeCode', () => {
    const remove = (ean: string, attributeCode = 'color') =>
      call('delete', '/api/products/:ean/attribute-overrides/:attributeCode', { ean, attributeCode });

    it('answers 400 for a blank attribute and 404 when there is no active edit', async () => {
      const ean = await product();
      expect((await remove(ean, '  ')).body?.code).toBe('INVALID_ATTRIBUTE');
      const reply = await remove(ean);
      expect([reply.status, reply.body?.code]).toEqual([404, 'NO_ACTIVE_OVERRIDE']);
    });

    it('restores the AI value (204), audits it and reopens an approval', async () => {
      const ean = await product();
      await override(ean);
      await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: await lastEvent(ean) });
      const reply = await remove(ean);
      expect(reply.status).toBe(204);
      expect(await statusOf(ean)).toBe('IN_REVIEW');
      expect(await eventTypes(ean)).toEqual([
        'ATTRIBUTE_OVERRIDDEN',
        'REVIEW_UPDATED',
        'ATTRIBUTE_OVERRIDE_REMOVED',
        'REVIEW_REOPENED',
      ]);
      expect((await remove(ean)).status).toBe(404);
    });
  });

  describe('POST .../evidence-files', () => {
    const upload = (ean: string, bytes: Buffer, attributeCode = 'color') =>
      call('post', '/api/products/:ean/attributes/:attributeCode/evidence-files', { ean, attributeCode }, { bytes });

    it('stores a PNG at a content-addressed path and is idempotent', async () => {
      const ean = await product();
      const first = await upload(ean, PNG);
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ contentType: 'image/png' });
      expect(String(first.body?.path)).toMatch(new RegExp(`^${ROOT}/manual/${ean}/color/[0-9a-f]{64}\\.png$`));
      expect((await upload(ean, PNG)).body?.path).toBe(first.body?.path);
    });

    it('refuses bytes that are not an image (415), a product without the attribute (400) and an oversized body (413)', async () => {
      const ean = await product();
      expect((await upload(ean, Buffer.from('<html></html>'))).body?.code).toBe('UNSUPPORTED_IMAGE_TYPE');
      expect((await upload(ean, PNG, 'nope')).body?.code).toBe('INVALID_PRODUCT_OR_ATTRIBUTE');
      const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
      const reply = await upload(ean, big);
      expect([reply.status, reply.body?.code]).toEqual([413, 'SCREENSHOT_TOO_LARGE']);
    });
  });

  describe('POST .../evidence', () => {
    const attach = (ean: string, body: Record<string, unknown>, attributeCode = 'color') =>
      call('post', '/api/products/:ean/attributes/:attributeCode/evidence', { ean, attributeCode }, { body });
    const ai = { attributeName: 'Color', runId: 'run-1', ...evidenceBody };

    it('answers 400 with the evidence rule that failed', async () => {
      const ean = await product();
      expect((await attach(ean, { ...ai, sourceUrl: 'http://example.com' })).body?.code).toBe('EVIDENCE_URL_NOT_HTTPS');
      expect((await attach(ean, { attributeName: 'Color', runId: 'run-1' })).body?.code).toBe('EVIDENCE_MISSING');
      expect((await attach(ean, ai, 'nope')).body?.code).toBe('INVALID_PRODUCT_OR_ATTRIBUTE');
    });

    it('attaches evidence to the AI value of the current run, audits it and reopens an approval', async () => {
      const ean = await product();
      await putReview(ean, { status: 'APPROVED', runId: 'run-1', basedOnEventId: null });
      const reply = await attach(ean, ai);
      expect(reply.status).toBe(201);
      expect(reply.body).toMatchObject({
        attribute_code: 'color',
        override_id: null,
        source_url: 'https://example.com/spec',
      });
      expect(await statusOf(ean)).toBe('IN_REVIEW');
      expect(await eventTypes(ean)).toEqual(['REVIEW_UPDATED', 'EVIDENCE_ADDED', 'REVIEW_REOPENED']);
    });

    it('answers 409 REVIEW_STALE for evidence of the AI value on a run that is no longer the current one', async () => {
      const ean = await product();
      const reply = await attach(ean, { ...ai, runId: 'run-0' });
      expect([reply.status, reply.body?.code]).toEqual([409, 'REVIEW_STALE']);
      expect((reply.body?.conflict as { latestEventId: string | null }).latestEventId).toBeNull();
    });

    it('links the evidence to the active edit, whatever run the page sent', async () => {
      const ean = await product();
      await override(ean);
      const reply = await attach(ean, { ...ai, runId: 'run-0' });
      expect(reply.status).toBe(201);
      expect(reply.body?.override_id).toBeTruthy();
    });
  });

  describe('DELETE .../evidence/:evidenceId', () => {
    const removeEvidence = (ean: string, evidenceId: string, attributeCode = 'color') =>
      call('delete', '/api/products/:ean/attributes/:attributeCode/evidence/:evidenceId', {
        ean,
        attributeCode,
        evidenceId,
      });

    it('answers 400 for a bad id and 404 for an unknown or already removed evidence', async () => {
      const ean = await product();
      expect((await removeEvidence(ean, 'x')).body?.code).toBe('INVALID_EVIDENCE');
      expect((await removeEvidence(ean, '999999')).body?.code).toBe('EVIDENCE_NOT_FOUND');
    });

    it('removes evidence of the AI value (204) and audits it; the row stays inactive', async () => {
      const ean = await product();
      const added = await call(
        'post',
        '/api/products/:ean/attributes/:attributeCode/evidence',
        { ean, attributeCode: 'color' },
        {
          body: { attributeName: 'Color', runId: 'run-1', ...evidenceBody },
        }
      );
      const id = String(added.body?.id);
      expect((await removeEvidence(ean, id)).status).toBe(204);
      expect(await eventTypes(ean)).toEqual(['EVIDENCE_ADDED', 'EVIDENCE_REMOVED']);
      const [row] = await rows(`SELECT active, removed_by FROM ${A}.attribute_evidence WHERE id = $1`, [id]);
      expect(row).toEqual({ active: false, removed_by: 'rita@x.com' });
      expect((await removeEvidence(ean, id)).status).toBe(404);
    });

    it('answers 409 LAST_EVIDENCE for the only evidence of an edit, and removes it once another exists', async () => {
      const ean = await product();
      const created = await override(ean);
      const only = String(created.body?.evidence_id);
      const refused = await removeEvidence(ean, only);
      expect([refused.status, refused.body?.code]).toEqual([409, 'LAST_EVIDENCE']);
      expect((refused.body?.conflict as { latestEventId: string }).latestEventId).toBe(await lastEvent(ean));
      const second = await call(
        'post',
        '/api/products/:ean/attributes/:attributeCode/evidence',
        { ean, attributeCode: 'color' },
        {
          body: { attributeName: 'Color', runId: null, sourceUrl: 'https://example.com/other', excerpt: 'blue' },
        }
      );
      expect((await removeEvidence(ean, only)).status).toBe(204);
      expect((await removeEvidence(ean, String(second.body?.id))).status).toBe(409);
    });
  });

  it('admin reaches the same routes (capability union)', async () => {
    const ean = await product();
    const reply = await call(
      'put',
      '/api/products/:ean/review',
      { ean },
      { body: { status: 'IN_REVIEW', runId: 'run-1', basedOnEventId: null }, headers: ANA }
    );
    expect(reply.status).toBe(200);
  });
});
