import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { runMigrations } from '../db/migrate';
import { loadLakebaseQueries } from '../lakebase-queries';
import { setupCatalogRoutes } from './catalog-routes';
import { setupCriticalityRoutes } from './criticality-routes';
import { runLakebaseQuery } from './lakebase-query-routes';
import { runRoute, type RouteReply } from './route-harness';

/**
 * The review domain (BE-9) at route level on a real Postgres: criticality, edit rules by class, attribute checks,
 * reject reasons and rule suggestions, the stale check on every status, blockers, the review bundle, the published
 * diff, the queue summary and the monthly reject report. Runs when BRICKFILL_TEST_PG=1 with discrete
 * BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD (a throwaway database; never a URL).
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');
const fixtureSql = join(process.cwd(), '..', '..', 'scripts', 'dev-fixtures', 'sql');

const as = (email: string, id: string) => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const RITA = as('rita@x.com', 'u-rita');
const BIA = as('bia@x.com', 'u-bia');
const ANA = as('ana@x.com', 'u-ana');
const REQUESTER = as('req@x.com', 'u-req');
const ROOT = '/Volumes/main/brickfill/manual_evidence';
const source = { sourceUrl: 'https://example.com/spec', excerpt: 'Weight: 1 kg' };

interface Body {
  code?: string;
  error?: string;
  blockers?: { code: string; target: { kind: string; key: string }; messageCode: string; params: unknown }[];
  conflict?: { latestEventId: string | null; by: string | null; at: string | null; changes: { field: string }[] };
  [key: string]: unknown;
}
type Reply = Omit<RouteReply, 'body'> & { body?: Body };

describe.skipIf(!enabled)('review domain on Postgres', () => {
  const tag = `bfd_${randomBytes(4).toString('hex')}`;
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
  const envBefore = {
    app: process.env.LAKEBASE_APP_SCHEMA,
    results: process.env.LAKEBASE_RESULTS_SCHEMA,
    serving: process.env.LAKEBASE_SYNC_SCHEMA,
  };
  let counter = 0;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const newEan = () => `7${String(Date.now() % 1e6).padStart(6, '0')}${String(++counter).padStart(6, '0')}`;

  interface Attr {
    code: string;
    value?: string | null;
    required?: boolean;
    applicable?: boolean;
    confidence?: number;
    evidence?: string[];
  }

  /** A product with a result (run `run-1`), in a subcategory whose attributes carry the given unit and role. */
  async function product(
    options: {
      attributes?: Attr[];
      title?: string;
      subcategory?: string;
      hasContent?: boolean;
      issues?: [string, string, string][];
    } = {}
  ) {
    const ean = newEan();
    const subcategory = options.subcategory ?? 'sub-1';
    await pool.query(
      `INSERT INTO ${V}.products (gtin, product_id, title, brand, category_id, category, subcategory_id, subcategory, is_active)
       VALUES ($1, $1, $2, 'Acme', 'cat-1', 'Cat One', $3, 'Sub', TRUE)`,
      [ean, options.title ?? `Product ${ean}`, subcategory]
    );
    await pool.query(
      `INSERT INTO ${R}.product_enrichment
         (ean, run_id, status, result_json, created_at, generated_title, category_id, category, subcategory_id, content_profile)
       VALUES ($1, 'run-1', 'OK', $2, NOW() AT TIME ZONE 'UTC', $3, 'cat-1', 'Cat One', $4, 'default')`,
      [ean, options.hasContent === false ? null : '{}', options.title ?? `Product ${ean}`, subcategory]
    );
    const attributes = options.attributes ?? [{ code: 'color' }, { code: 'weight' }];
    let row = 0;
    for (const a of attributes) {
      row += 1;
      await pool.query(
        `INSERT INTO ${R}.product_attribute
           (run_id, ean, row_id, attribute_code, attribute_name, attribute_value, required, applicable, confidence, evidence_urls_json)
         VALUES ('run-1', $1, $2, $3, $3, $4, $5, $6, $7, $8)`,
        [
          ean,
          row,
          a.code,
          a.value === undefined ? 'x' : a.value,
          a.required ?? false,
          a.applicable ?? true,
          a.confidence ?? 0.9,
          JSON.stringify(a.evidence ?? []),
        ]
      );
    }
    let issue = 0;
    for (const [code, severity, field] of options.issues ?? []) {
      issue += 1;
      await pool.query(
        `INSERT INTO ${R}.validation_issue (run_id, ean, row_id, issue_code, severity, field, message)
         VALUES ('run-1', $1, $2, $3, $4, $5, 'm')`,
        [ean, issue, code, severity, field]
      );
    }
    return ean;
  }

  async function call(
    method: string,
    path: string,
    params: Record<string, string>,
    options: { headers?: Record<string, string>; body?: unknown } = {}
  ): Promise<Reply> {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return (await runRoute(route.handlers, { headers: options.headers ?? RITA, body: options.body, params })) as Reply;
  }
  const lastEvent = async (ean: string) =>
    ((await rows(`SELECT MAX(id)::text AS id FROM ${A}.audit_event WHERE product_ean = $1`, [ean]))[0]?.id ?? null) as
      | string
      | null;
  const putReview = (ean: string, body: unknown, headers = RITA) =>
    call('put', '/api/products/:ean/review', { ean }, { body, headers });
  /** A decision on exactly what the page shows: the current run and the latest event. */
  const decide = async (ean: string, status: string, extra: Record<string, unknown> = {}, headers = RITA) =>
    putReview(ean, { status, runId: 'run-1', basedOnEventId: await lastEvent(ean), ...extra }, headers);
  const override = (ean: string, attributeCode: string, body: Record<string, unknown> = {}, headers = RITA) =>
    call(
      'post',
      '/api/products/:ean/attribute-overrides',
      { ean },
      {
        headers,
        body: { attributeCode, attributeName: attributeCode, value: 'new', reason: 'a long enough reason', ...body },
      }
    );
  const setCriticality = (attributeId: string, criticality: string | null, expectedRevision: number, headers = ANA) =>
    call(
      'put',
      '/api/criticality/:subcategoryId/:attributeId',
      { subcategoryId: 'sub-1', attributeId },
      {
        headers,
        body: { criticality, expectedRevision },
      }
    );
  const check = (ean: string, code: string, body: unknown, headers = RITA) =>
    call('put', '/api/products/:ean/attributes/:attributeCode/check', { ean, attributeCode: code }, { headers, body });
  const bundle = (ean: string) => call('get', '/api/products/:ean/review', { ean });
  const statusOf = async (ean: string) =>
    (await rows(`SELECT status FROM ${A}.product_review WHERE product_ean = $1`, [ean]))[0]?.status;
  const attrs = (reply: Reply) => reply.body?.attributes as Record<string, unknown>[];
  const attrOf = (reply: Reply, code: string) => attrs(reply).find((a) => a.code === code)!;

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
    // the loader adds these two (an older results table lacks them): the ALTER is a no-op on the current baseline
    await pool.query(
      `ALTER TABLE ${R}.attribute_requirement_source ADD COLUMN IF NOT EXISTS unit TEXT,
         ADD COLUMN IF NOT EXISTS attribute_role TEXT`
    );
    await pool.query(
      `INSERT INTO ${R}.attribute_requirement_source (subcategory_id, attribute_id, attribute_name, unit, attribute_role)
       VALUES ('sub-1', 'weight', 'Weight', 'kg', NULL), ('sub-1', 'size', 'Size', NULL, 'size'),
              ('sub-1', 'color', 'Color', NULL, 'color'), ('sub-1', 'material', 'Material', NULL, NULL),
              ('sub-1', 'blurb', 'Blurb', NULL, NULL)`
    );
    process.env.LAKEBASE_APP_SCHEMA = schemas.app.name;
    process.env.LAKEBASE_RESULTS_SCHEMA = schemas.results.name;
    process.env.LAKEBASE_SYNC_SCHEMA = schemas.serving.name;
    installAuthz(
      createAuthz({
        db: pool,
        schema: A,
        env: { LAKEBASE_APP_SCHEMA: schemas.app.name, APP_ADMINS: 'ana@x.com', TIMEZONE_ID: 'UTC' },
      })
    );
    await pool.query(
      `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES
         ('rita@x.com', '{REVIEWER}', 't'), ('bia@x.com', '{REVIEWER}', 't'), ('req@x.com', '{REQUESTER}', 't'),
         ('ana@x.com', '{ADMIN}', 't')
       ON CONFLICT (email) DO NOTHING`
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
    await setupCatalogRoutes(appkit as never, { root: ROOT, volume: () => volume } as never);
    await setupCriticalityRoutes(appkit as never);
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
  beforeEach(async () => {
    await pool.query(`DELETE FROM ${A}.attribute_criticality_override`);
  });

  describe('migration 080_review', () => {
    it('creates the review tables and is safe to run again', async () => {
      const again = await runMigrations(pool, { directory: migrationsDir, schemas });
      expect(again.applied).toEqual([]);
      expect(again.skipped).toContain('080_review');
      for (const table of ['attribute_criticality_override', 'attribute_check', 'rule_suggestion']) {
        expect((await rows(`SELECT to_regclass($1) IS NOT NULL AS found`, [`${A}.${table}`]))[0]?.found, table).toBe(
          true
        );
      }
    });

    it('refuses values outside the vocabularies', async () => {
      await expect(
        pool.query(
          `INSERT INTO ${A}.attribute_criticality_override (subcategory_id, attribute_id, criticality, updated_by)
           VALUES ('s', 'a', 'URGENT', 'm')`
        )
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.attribute_check (product_ean, run_id, attribute_code, state, by_user)
           VALUES ('1', 'r', 'a', 'MAYBE', 'm')`
        )
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.rule_suggestion (scope, scope_id, reason_code, status, created_by)
           VALUES ('ATTRIBUTE', 's', 'OTHER', 'DONE', 'm')`
        )
      ).rejects.toThrow();
    });
  });

  describe('criticality', () => {
    it('lists the attributes of a subcategory with the default from unit and role, and no override', async () => {
      const reply = await call('get', '/api/criticality/:subcategoryId', { subcategoryId: 'sub-1' });
      expect(reply.status).toBe(200);
      const byId = Object.fromEntries(
        (
          reply.body?.attributes as {
            attributeId: string;
            default: string;
            effective: string;
            override: string | null;
          }[]
        ).map((a) => [a.attributeId, a])
      );
      expect(byId.weight).toMatchObject({ default: 'CRITICAL', effective: 'CRITICAL', override: null }); // unit
      expect(byId.size).toMatchObject({ default: 'CRITICAL' }); // role size
      expect(byId.color).toMatchObject({ default: 'STANDARD' });
      expect(byId.material).toMatchObject({ default: 'STANDARD' }); // no signal
    });

    it('treats every attribute as STANDARD while the loader has not added unit and attribute_role', async () => {
      await pool.query(`ALTER TABLE ${R}.attribute_requirement_source RENAME COLUMN unit TO unit_off`);
      await pool.query(`ALTER TABLE ${R}.attribute_requirement_source RENAME COLUMN attribute_role TO role_off`);
      try {
        const reply = await call('get', '/api/criticality/:subcategoryId', { subcategoryId: 'sub-1' });
        expect(reply.status).toBe(200);
        expect((reply.body?.attributes as { default: string }[]).map((a) => a.default)).toEqual(
          Array(5).fill('STANDARD')
        );
      } finally {
        await pool.query(`ALTER TABLE ${R}.attribute_requirement_source RENAME COLUMN unit_off TO unit`);
        await pool.query(`ALTER TABLE ${R}.attribute_requirement_source RENAME COLUMN role_off TO attribute_role`);
      }
    });

    it('saves an override with the revision, audits it, and lets the next save use the new revision', async () => {
      const first = await setCriticality('color', 'CRITICAL', 0);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        subcategoryId: 'sub-1',
        attributeId: 'color',
        criticality: 'CRITICAL',
        revision: 1,
      });
      const second = await setCriticality('color', 'EDITORIAL', 1);
      expect(second.body).toMatchObject({ criticality: 'EDITORIAL', revision: 2 });
      const listed = await call('get', '/api/criticality/:subcategoryId', { subcategoryId: 'sub-1' });
      expect(
        (listed.body?.attributes as { attributeId: string; override: string; effective: string }[]).find(
          (a) => a.attributeId === 'color'
        )
      ).toMatchObject({ default: 'STANDARD', override: 'EDITORIAL', effective: 'EDITORIAL', revision: 2 });
      const events = await rows(
        `SELECT event_type, actor, after_value FROM ${A}.audit_event WHERE event_type = 'CRITICALITY_OVERRIDE_SET'
         AND object_id = 'sub-1/color' ORDER BY id`
      );
      expect(events).toEqual([
        { event_type: 'CRITICALITY_OVERRIDE_SET', actor: 'ana@x.com', after_value: 'CRITICAL' },
        { event_type: 'CRITICALITY_OVERRIDE_SET', actor: 'ana@x.com', after_value: 'EDITORIAL' },
      ]);
    });

    it('reports the latest audit event as the conflict even when ids cross a digit boundary', async () => {
      // ids 99999 then 100000: ordered as text the older one would win
      await pool.query(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 99998)`);
      await setCriticality('color', 'CRITICAL', 0);
      await setCriticality('color', 'EDITORIAL', 1);
      const stale = await setCriticality('color', 'CRITICAL', 1);
      expect([stale.status, stale.body?.code]).toEqual([409, 'RULE_CONFLICT']);
      expect(stale.body?.conflict).toMatchObject({
        latestEventId: '100000',
        changes: [{ field: 'criticality', before: 'CRITICAL', after: 'EDITORIAL' }],
      });
    });

    it('answers 409 RULE_CONFLICT with the current revision when someone else saved first', async () => {
      await setCriticality('color', 'CRITICAL', 0);
      const stale = await setCriticality('color', 'EDITORIAL', 0);
      expect([stale.status, stale.body?.code]).toEqual([409, 'RULE_CONFLICT']);
      expect(stale.body?.currentRevision).toBe(1);
      const [latest] = await rows(
        `SELECT e.id::text AS id, e.created_at FROM ${A}.audit_event e
         WHERE e.event_type = 'CRITICALITY_OVERRIDE_SET' AND e.object_id = 'sub-1/color' ORDER BY e.id DESC LIMIT 1`
      );
      expect(stale.body?.conflict).toEqual({
        latestEventId: latest!.id,
        by: 'ana@x.com',
        at: (latest!.created_at as Date).toISOString(),
        changes: [{ field: 'criticality', label: null, before: null, after: 'CRITICAL' }],
      });
      // nothing was written by the refused save
      expect(
        (
          await rows(
            `SELECT criticality, revision FROM ${A}.attribute_criticality_override WHERE attribute_id = 'color'`
          )
        )[0]
      ).toEqual({
        criticality: 'CRITICAL',
        revision: 1,
      });
    });

    it('clears an override with null and goes back to the default', async () => {
      await setCriticality('weight', 'EDITORIAL', 0);
      const cleared = await setCriticality('weight', null, 1);
      expect(cleared.body).toMatchObject({ criticality: null, revision: 2 });
      const listed = await call('get', '/api/criticality/:subcategoryId', { subcategoryId: 'sub-1' });
      expect(
        (listed.body?.attributes as { attributeId: string; effective: string }[]).find(
          (a) => a.attributeId === 'weight'
        )?.effective
      ).toBe('CRITICAL');
    });

    it('answers 400 for an unknown class or a missing revision, 403 without rules.edit', async () => {
      expect((await setCriticality('color', 'URGENT', 0)).body?.code).toBe('INVALID_CRITICALITY');
      const noRevision = await call(
        'put',
        '/api/criticality/:subcategoryId/:attributeId',
        { subcategoryId: 'sub-1', attributeId: 'color' },
        {
          headers: ANA,
          body: { criticality: 'CRITICAL' },
        }
      );
      expect(noRevision.body?.code).toBe('INVALID_CRITICALITY');
      const denied = await setCriticality('color', 'CRITICAL', 0, RITA);
      expect([denied.status, denied.body?.code]).toEqual([403, 'FORBIDDEN']);
    });
  });

  describe('POST attribute-overrides: the edit rules by class', () => {
    it('CRITICAL (a unit) refuses an edit without evidence and accepts one with it', async () => {
      const ean = await product({ attributes: [{ code: 'weight' }] });
      const refused = await override(ean, 'weight', { value: '2 kg' });
      expect([refused.status, refused.body?.code]).toEqual([400, 'EVIDENCE_MISSING']);
      expect((await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1`, [ean])).length).toBe(0);
      const accepted = await override(ean, 'weight', { value: '2 kg', evidence: source });
      expect(accepted.status).toBe(201);
      expect(accepted.body?.evidence_id).toBeTruthy();
    });

    it('STANDARD (no signal) needs a source or a reason of 10 characters, and keeps no evidence row without a source', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const refused = await override(ean, 'material', { reason: 'too short' });
      expect([refused.status, refused.body?.code]).toEqual([400, 'REASON_OR_SOURCE_REQUIRED']);
      const byReason = await override(ean, 'material', { reason: 'the box says steel' });
      expect(byReason.status).toBe(201);
      expect(byReason.body?.evidence_id).toBeNull();
      expect((await rows(`SELECT 1 FROM ${A}.attribute_evidence WHERE product_ean = $1`, [ean])).length).toBe(0);
      const bySource = await override(ean, 'material', { reason: 'abc', evidence: source });
      expect(bySource.status).toBe(201);
      expect(bySource.body?.evidence_id).toBeTruthy();
    });

    it('EDITORIAL (an override) needs no evidence but refuses an emoji, a link or too long a text', async () => {
      await setCriticality('blurb', 'EDITORIAL', 0);
      const ean = await product({ attributes: [{ code: 'blurb' }] });
      const emoji = await override(ean, 'blurb', { value: 'Best ever 🔥', reason: 'abc' });
      expect([emoji.status, emoji.body?.code, emoji.body?.rules]).toEqual([400, 'EDITORIAL_RULE_FAILED', ['EMOJI']]);
      const link = await override(ean, 'blurb', { value: 'see https://shop.example', reason: 'abc' });
      expect(link.body?.rules).toEqual(['LINK']);
      const long = await override(ean, 'blurb', { value: 'x'.repeat(400), reason: 'abc' });
      expect(long.body?.rules).toEqual(['LENGTH']);
      const clean = await override(ean, 'blurb', { value: 'A sturdy, simple case.', reason: 'abc' });
      expect(clean.status).toBe(201);
      expect(clean.body?.evidence_id).toBeNull();
    });

    it('follows an override of the class: a STANDARD attribute made CRITICAL then needs evidence', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await setCriticality('material', 'CRITICAL', 0);
      const refused = await override(ean, 'material', { reason: 'the box says steel' });
      expect(refused.body?.code).toBe('EVIDENCE_MISSING');
    });

    it('serializes two simultaneous edits of one attribute: both succeed, the later replaces the earlier', async () => {
      // Without an expectedEventId there is no version to check: both writers take the product's advisory lock in turn, so
      // neither sees a conflict (the OVERRIDE_CONFLICT 409 is only reachable by a writer outside that lock).
      const ean = await product({ attributes: [{ code: 'material' }] });
      const replies = await Promise.all([
        override(ean, 'material', { value: 'a' }),
        override(ean, 'material', { value: 'b' }),
      ]);
      expect(replies.map((reply) => reply.status)).toEqual([201, 201]);
      const active = await rows(`SELECT value FROM ${A}.attribute_override WHERE product_ean = $1 AND active`, [ean]);
      expect(active).toHaveLength(1);
      const trail = await rows(
        `SELECT before_value, after_value FROM ${A}.audit_event
         WHERE product_ean = $1 AND event_type = 'ATTRIBUTE_OVERRIDDEN' ORDER BY id`,
        [ean]
      );
      // the second writer saw the first one's value as the one it replaced, and the survivor is the last written
      expect(trail).toHaveLength(2);
      expect(trail[0]!.before_value).toBeNull(); // no earlier edit: before is the previous edit, not the AI value
      expect(trail[1]!.before_value).toBe(trail[0]!.after_value);
      expect(active[0]!.value).toBe(trail[1]!.after_value);
    });
  });

  describe('POST attribute-overrides: expectedEventId', () => {
    it('answers 409 REVIEW_STALE with the conflict when the product changed since the event the editor saw', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const seen = await lastEvent(ean);
      expect((await override(ean, 'material', { value: 'first', expectedEventId: seen })).status).toBe(201);
      const stale = await override(ean, 'material', { value: 'second', expectedEventId: seen });
      expect([stale.status, stale.body?.code]).toEqual([409, 'REVIEW_STALE']);
      expect((stale.body?.conflict as { latestEventId: string }).latestEventId).toBe(await lastEvent(ean));
      const active = await rows(`SELECT value FROM ${A}.attribute_override WHERE product_ean = $1 AND active`, [ean]);
      expect(active.map((r) => r.value)).toEqual(['first']);
    });

    it('saves when the event is the latest one, and a client that sends none keeps working', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'IN_REVIEW');
      const fresh = await override(ean, 'material', { value: 'a', expectedEventId: await lastEvent(ean) });
      expect(fresh.status).toBe(201);
      expect((await override(ean, 'material', { value: 'b' })).status).toBe(201);
    });

    it('treats null as "no event seen yet": stale once any event exists', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'IN_REVIEW');
      const reply = await override(ean, 'material', { value: 'a', expectedEventId: null });
      expect([reply.status, reply.body?.code]).toEqual([409, 'REVIEW_STALE']);
    });

    it("refuses the event id of another product: it is not this product's latest event", async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const other = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'IN_REVIEW');
      await decide(other, 'IN_REVIEW');
      const foreign = await lastEvent(other);
      expect(foreign).not.toBe(await lastEvent(ean));
      const reply = await override(ean, 'material', { value: 'a', expectedEventId: foreign });
      expect([reply.status, reply.body?.code]).toEqual([409, 'REVIEW_STALE']);
      expect(await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1`, [ean])).toHaveLength(0);
    });

    it('a double submit of one page saves once: the second is refused as stale', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'IN_REVIEW');
      const seen = await lastEvent(ean);
      const replies = await Promise.all([
        override(ean, 'material', { value: 'a', expectedEventId: seen }),
        override(ean, 'material', { value: 'b', expectedEventId: seen }),
      ]);
      expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
      expect(await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1`, [ean])).toHaveLength(1);
      expect(
        await rows(`SELECT 1 FROM ${A}.audit_event WHERE product_ean = $1 AND event_type = 'ATTRIBUTE_OVERRIDDEN'`, [
          ean,
        ])
      ).toHaveLength(1);
    });

    it('an edit and a review decision on the same page: one succeeds, the other is refused', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'IN_REVIEW');
      const seen = await lastEvent(ean);
      const [edited, decided] = await Promise.all([
        override(ean, 'material', { value: 'a', expectedEventId: seen }),
        putReview(ean, { status: 'REJECTED', runId: 'run-1', basedOnEventId: seen, reasonCode: 'OTHER', notes: 'no' }),
      ]);
      const statuses = [edited.status, decided.status];
      expect(statuses.filter((status) => status === 409)).toHaveLength(1);
      expect(statuses.filter((status) => status < 300)).toHaveLength(1);
    });

    it.each([
      ['not a number', 'abc'],
      ['negative', '-1'],
      ['a fraction', 1.5],
      ['too long', '9'.repeat(25)],
      ['an object', { id: 1 }],
      ['a list', ['1']],
      ['a boolean', true],
    ])('refuses a malformed expectedEventId (%s) with 400 and writes nothing', async (_name, bad) => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const reply = await override(ean, 'material', { value: 'a', expectedEventId: bad });
      expect([reply.status, reply.body?.code]).toEqual([400, 'INVALID_ATTRIBUTE_OVERRIDE']);
      expect(await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1`, [ean])).toHaveLength(0);
      expect(await rows(`SELECT 1 FROM ${A}.audit_event WHERE product_ean = $1`, [ean])).toHaveLength(0);
    });

    it('refuses an oversized value or reason with 400 and writes nothing', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const expectedEventId = await lastEvent(ean);
      for (const body of [{ value: 'x'.repeat(4001) }, { reason: 'r'.repeat(2001) }]) {
        const reply = await override(ean, 'material', { ...body, expectedEventId });
        expect(reply.status).toBe(400);
      }
      expect(await rows(`SELECT 1 FROM ${A}.attribute_override WHERE product_ean = $1`, [ean])).toHaveLength(0);
    });
  });

  describe('PUT .../attributes/:code/check', () => {
    it('saves the check, audits ATTRIBUTE_CHECKED and does not reopen an approval', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await decide(ean, 'APPROVED');
      const reply = await check(ean, 'material', { state: 'ACCEPTED', expectedEventId: await lastEvent(ean) });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        attributeCode: 'material',
        runId: 'run-1',
        state: 'ACCEPTED',
        by: 'rita@x.com',
      });
      expect(await statusOf(ean)).toBe('APPROVED');
      const [event] = await rows(
        `SELECT event_type, field_key, after_value, actor FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id DESC LIMIT 1`,
        [ean]
      );
      expect(event).toEqual({
        event_type: 'ATTRIBUTE_CHECKED',
        field_key: 'attribute.material',
        after_value: 'ACCEPTED',
        actor: 'rita@x.com',
      });
      const stored = await rows(
        `SELECT state, by_user, event_id::text AS event_id FROM ${A}.attribute_check WHERE product_ean = $1`,
        [ean]
      );
      expect(stored).toEqual([{ state: 'ACCEPTED', by_user: 'rita@x.com', event_id: await lastEvent(ean) }]);
    });

    it('changes and clears the state, one row per product, run and attribute', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await check(ean, 'material', { state: 'ACCEPTED', expectedEventId: null });
      const cleared = await check(ean, 'material', {
        state: 'CLEARED',
        reason: 'Not on the manufacturer page',
        expectedEventId: await lastEvent(ean),
      });
      expect(cleared.body?.state).toBe('CLEARED');
      expect((await rows(`SELECT state FROM ${A}.attribute_check WHERE product_ean = $1`, [ean])).length).toBe(1);
      expect(attrOf(await bundle(ean), 'material').checkState).toBe('CLEARED');
    });

    it('needs a reason of 3 to 500 characters to clear a value: 400 REASON_REQUIRED and nothing written', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const before = await lastEvent(ean);
      for (const extra of [{}, { reason: '' }, { reason: '  ab  ' }, { reason: 'x'.repeat(501) }, { reason: 7 }]) {
        const reply = await check(ean, 'material', { state: 'CLEARED', expectedEventId: before, ...extra });
        expect([reply.status, reply.body?.code], JSON.stringify(extra)).toEqual([400, 'REASON_REQUIRED']);
      }
      expect(await lastEvent(ean)).toBe(before);
      expect((await rows(`SELECT 1 FROM ${A}.attribute_check WHERE product_ean = $1`, [ean])).length).toBe(0);
    });

    it('writes the trimmed reason of a clearing into the ATTRIBUTE_CHECKED audit event', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const reply = await check(ean, 'material', {
        state: 'CLEARED',
        reason: '  Value is not on the source page  ',
        expectedEventId: await lastEvent(ean),
      });
      expect(reply.status).toBe(200);
      const [event] = await rows(
        `SELECT event_type, after_value, reason FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id DESC LIMIT 1`,
        [ean]
      );
      expect(event).toEqual({
        event_type: 'ATTRIBUTE_CHECKED',
        after_value: 'CLEARED',
        reason: 'Value is not on the source page',
      });
    });

    it('takes an optional reason when accepting, and refuses one that is out of range', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const refused = await check(ean, 'material', {
        state: 'ACCEPTED',
        reason: 'x'.repeat(501),
        expectedEventId: null,
      });
      expect([refused.status, refused.body?.code]).toEqual([400, 'INVALID_CHECK']);
      const short = await check(ean, 'material', { state: 'ACCEPTED', reason: 'no', expectedEventId: null });
      expect([short.status, short.body?.code]).toEqual([400, 'INVALID_CHECK']);
      const accepted = await check(ean, 'material', {
        state: 'ACCEPTED',
        reason: 'Matches the datasheet',
        expectedEventId: null,
      });
      expect(accepted.status).toBe(200);
      const [event] = await rows(
        `SELECT reason FROM ${A}.audit_event WHERE product_ean = $1 AND event_type = 'ATTRIBUTE_CHECKED'`,
        [ean]
      );
      expect(event?.reason).toBe('Matches the datasheet');
      // no reason at all stays fine for ACCEPTED
      const bare = await product({ attributes: [{ code: 'material' }] });
      expect((await check(bare, 'material', { state: 'ACCEPTED', expectedEventId: null })).status).toBe(200);
    });

    it('answers 409 REVIEW_STALE with conflict.latestEventId when the product changed since the page loaded', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      await override(ean, 'material');
      const stale = await check(ean, 'material', { state: 'ACCEPTED', expectedEventId: null });
      expect([stale.status, stale.body?.code]).toEqual([409, 'REVIEW_STALE']);
      expect(stale.body?.conflict?.latestEventId).toBe(await lastEvent(ean));
      expect((await rows(`SELECT 1 FROM ${A}.attribute_check WHERE product_ean = $1`, [ean])).length).toBe(0);
    });

    it('names the newest event as the conflict when ids cross a digit boundary (9999 then 10000)', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      // other boundaries than the criticality test above: this file's sequence must not hand out an id twice
      await pool.query(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 9998)`);
      await override(ean, 'material', { value: 'steel' });
      await override(ean, 'material', { value: 'carbon' });
      const stale = await check(ean, 'material', { state: 'ACCEPTED', expectedEventId: null });
      expect([stale.status, stale.body?.code]).toEqual([409, 'REVIEW_STALE']);
      expect(Number(stale.body?.conflict?.latestEventId)).toBeGreaterThanOrEqual(10000);
      expect(stale.body?.conflict?.latestEventId).toBe(await lastEvent(ean));
    });

    it('answers 400 for an unknown state, an unknown attribute, EDITED without an edit; 403 without review.act', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const base = { expectedEventId: null };
      expect((await check(ean, 'material', { ...base, state: 'MAYBE' })).body?.code).toBe('INVALID_CHECK');
      expect((await check(ean, 'nope', { ...base, state: 'ACCEPTED' })).body?.code).toBe(
        'INVALID_PRODUCT_OR_ATTRIBUTE'
      );
      expect((await check(ean, 'material', { ...base, state: 'EDITED' })).body?.code).toBe('INVALID_CHECK');
      expect((await check(ean, 'material', { ...base, state: 'ACCEPTED' }, REQUESTER)).status).toBe(403);
    });
  });

  describe('GET /api/products/:ean/review-state, evidence of an unrecorded run', () => {
    it('splits on the microsecond: evidence 400 µs before the result, in the same millisecond, is not of this result', async () => {
      const ean = await product({ attributes: [{ code: 'color' }, { code: 'weight' }] });
      // the result was written at .123900; evidence without a run at .123500 (before it) and at .123950 (after it)
      await pool.query(
        `UPDATE ${R}.product_enrichment SET created_at = TIMESTAMP '2026-12-01 10:00:00.123900' WHERE ean = $1`,
        [ean]
      );
      await pool.query(
        `INSERT INTO ${A}.attribute_evidence (product_ean, attribute_code, attribute_name, source_url, excerpt, created_by, created_at)
         VALUES ($1, 'color', 'color', 'https://example.com/a', 'before', 'rita@x.com', TIMESTAMPTZ '2026-12-01 10:00:00.123500+00'),
                ($1, 'weight', 'weight', 'https://example.com/b', 'after', 'rita@x.com', TIMESTAMPTZ '2026-12-01 10:00:00.123950+00')`,
        [ean]
      );
      const reply = await call('get', '/api/products/:ean/review-state', { ean });
      expect((reply.body?.evidence as { attribute_code: string }[]).map((item) => item.attribute_code)).toEqual([
        'weight',
      ]);
    });
  });

  describe('PUT /api/products/:ean/review', () => {
    it('answers 400 REASON_REQUIRED for a rejection without a known reasonCode, or OTHER without a note', async () => {
      const ean = await product();
      for (const extra of [{}, { reasonCode: 'BAD' }, { reasonCode: 'OTHER' }, { reasonCode: 'OTHER', note: '  ' }]) {
        const reply = await decide(ean, 'REJECTED', extra);
        expect([reply.status, reply.body?.code], JSON.stringify(extra)).toEqual([400, 'REASON_REQUIRED']);
      }
      expect(await statusOf(ean)).toBeUndefined();
    });

    it('rejects with a reason: stored on the audit event with the note, and OTHER accepted with a note', async () => {
      const ean = await product();
      const reply = await decide(ean, 'REJECTED', { reasonCode: 'SOURCE_OUTDATED', note: 'old datasheet' });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ status: 'REJECTED' });
      const [event] = await rows(
        `SELECT event_type, reason, reason_code, after_value FROM ${A}.audit_event WHERE product_ean = $1`,
        [ean]
      );
      expect(event).toEqual({
        event_type: 'REVIEW_UPDATED',
        reason: 'old datasheet',
        reason_code: 'SOURCE_OUTDATED',
        after_value: 'REJECTED',
      });
      const other = await product();
      expect((await decide(other, 'REJECTED', { reasonCode: 'OTHER', note: 'see ticket 12' })).status).toBe(200);
    });

    it('ignores a reasonCode on a status that is not a rejection', async () => {
      const ean = await product();
      expect((await decide(ean, 'IN_REVIEW', { reasonCode: 'SOURCE_OUTDATED' })).status).toBe(200);
      expect(
        (await rows(`SELECT reason_code FROM ${A}.audit_event WHERE product_ean = $1`, [ean]))[0]?.reason_code
      ).toBeNull();
    });

    it('creates a rule suggestion on request, and folds a repeat into the open one instead of duplicating it', async () => {
      const first = await product();
      const second = await product();
      const suggestRule = { scope: 'ATTRIBUTE', attribute: 'color' };
      const one = await decide(first, 'REJECTED', { reasonCode: 'WRONG_VARIANT', suggestRule });
      expect(one.status).toBe(200);
      expect(one.body?.ruleSuggestionId).toBeTruthy();
      const two = await decide(second, 'REJECTED', { reasonCode: 'WRONG_VARIANT', suggestRule });
      expect(two.body?.ruleSuggestionId).toBe(one.body?.ruleSuggestionId);
      const suggestions = await rows(
        `SELECT scope, scope_id, attribute_id, reason_code, example_eans, status, created_by
         FROM ${A}.rule_suggestion WHERE attribute_id = 'color'`
      );
      expect(suggestions).toEqual([
        {
          scope: 'ATTRIBUTE',
          scope_id: 'sub-1',
          attribute_id: 'color',
          reason_code: 'WRONG_VARIANT',
          example_eans: [first, second],
          status: 'OPEN',
          created_by: 'rita@x.com',
        },
      ]);
      const events = await rows(`SELECT event_type FROM ${A}.audit_event WHERE product_ean = $1 ORDER BY id`, [first]);
      expect(events.map((e) => e.event_type)).toEqual(['REVIEW_UPDATED', 'RULE_SUGGESTED']);
    });

    it('scopes a suggestion to the category, and refuses one for an attribute the product does not have', async () => {
      const ean = await product();
      const category = await decide(ean, 'REJECTED', {
        reasonCode: 'OUT_OF_EDITORIAL_STANDARD',
        suggestRule: { scope: 'CATEGORY' },
      });
      expect(category.status).toBe(200);
      expect(
        (
          await rows(
            `SELECT scope, scope_id, attribute_id FROM ${A}.rule_suggestion WHERE reason_code = 'OUT_OF_EDITORIAL_STANDARD'`
          )
        )[0]
      ).toEqual({
        scope: 'CATEGORY',
        scope_id: 'cat-1',
        attribute_id: null,
      });
      const other = await product();
      const bad = await decide(other, 'REJECTED', {
        reasonCode: 'OTHER',
        note: 'n',
        suggestRule: { scope: 'ATTRIBUTE', attribute: 'nope' },
      });
      expect([bad.status, bad.body?.code]).toEqual([400, 'INVALID_REVIEW']);
      expect(await statusOf(other)).toBeUndefined();
    });

    it('applies the stale check to every status, with conflict.latestEventId and what changed', async () => {
      const ean = await product({ attributes: [{ code: 'material' }] });
      const seen = await lastEvent(ean);
      await override(ean, 'material', { value: 'changed' });
      for (const status of ['PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED']) {
        const reply = await putReview(ean, {
          status,
          runId: 'run-1',
          basedOnEventId: seen,
          reasonCode: 'SOURCE_OUTDATED',
        });
        expect([reply.status, reply.body?.code], status).toEqual([409, 'REVIEW_STALE']);
        expect(reply.body?.conflict?.latestEventId, status).toBe(await lastEvent(ean));
        expect(reply.body?.conflict?.by, status).toBe('rita@x.com');
        expect(
          reply.body?.conflict?.changes.map((c) => c.field),
          status
        ).toEqual(['attribute.material']);
      }
      expect(await statusOf(ean)).toBeUndefined();
      const wrongRun = await putReview(ean, {
        status: 'IN_REVIEW',
        runId: 'run-0',
        basedOnEventId: await lastEvent(ean),
      });
      expect(wrongRun.status).toBe(409);
      expect((await decide(ean, 'IN_REVIEW')).status).toBe(200);
    });

    it('carries conflict.latestEventId on NOTHING_TO_APPROVE too', async () => {
      const ean = await product({ hasContent: false });
      const reply = await decide(ean, 'APPROVED');
      expect([reply.status, reply.body?.code]).toEqual([409, 'NOTHING_TO_APPROVE']);
      expect(reply.body?.conflict).toHaveProperty('latestEventId');
    });

    it('answers 409 BLOCKED with the blockers when approving something that is not ready, and saves nothing', async () => {
      const ean = await product({
        attributes: [
          { code: 'weight', value: '1 kg' },
          { code: 'material', required: true, value: null },
        ],
        issues: [['TITLE_TOO_LONG', 'ERROR', 'title']],
      });
      const reply = await decide(ean, 'APPROVED');
      expect([reply.status, reply.body?.code]).toEqual([409, 'BLOCKED']);
      expect(reply.body?.blockers?.map((b) => `${b.code}:${b.target.key}`)).toEqual([
        'CRITICAL_WITHOUT_EVIDENCE:weight',
        'REQUIRED_MISSING:material',
        'VALIDATION_ERROR:title',
      ]);
      expect(reply.body?.blockers?.[0]).toMatchObject({
        target: { kind: 'attribute', key: 'weight' },
        messageCode: 'blockers.CRITICAL_WITHOUT_EVIDENCE',
      });
      expect(reply.body?.conflict?.latestEventId).toBe(await lastEvent(ean));
      expect(await statusOf(ean)).toBeUndefined();
    });

    it('lets a rejection and a send to review through even when the product is blocked', async () => {
      const ean = await product({ attributes: [{ code: 'weight', value: '1 kg' }] });
      expect((await decide(ean, 'IN_REVIEW')).status).toBe(200);
      expect((await decide(ean, 'REJECTED', { reasonCode: 'WRONG_VARIANT' })).status).toBe(200);
    });

    it('approves once the blockers are resolved: evidence on a CRITICAL value, and a check on an unverified one', async () => {
      const ean = await product({
        attributes: [{ code: 'weight', value: '1 kg', confidence: 0.2, evidence: ['https://e.example/w'] }],
      });
      const toCheck = await decide(ean, 'APPROVED');
      expect(toCheck.body?.blockers?.map((b) => b.code)).toEqual(['ATTRIBUTE_TO_CHECK']);
      await check(ean, 'weight', { state: 'ACCEPTED', expectedEventId: await lastEvent(ean) });
      const approved = await decide(ean, 'APPROVED');
      expect([approved.status, approved.body?.status]).toEqual([200, 'APPROVED']);
    });
  });

  describe('CLEARED and the verified-by-rule threshold (QA regression)', () => {
    const critical = (confidence: number) => ({
      attributes: [{ code: 'weight', value: '1 kg', confidence, evidence: ['https://e.example/w'] }],
    });

    it('blocks the approval of a CRITICAL attribute whose check was cleared, in the bundle and the approval alike', async () => {
      const ean = await product(critical(0.2));
      await check(ean, 'weight', { state: 'ACCEPTED', expectedEventId: null });
      await check(ean, 'weight', {
        state: 'CLEARED',
        reason: 'Not on the source',
        expectedEventId: await lastEvent(ean),
      });
      const shown = await bundle(ean);
      expect(attrOf(shown, 'weight').checkState).toBe('CLEARED');
      expect(shown.body?.blockers?.map((b) => `${b.code}:${b.target.key}`)).toEqual(['ATTRIBUTE_TO_CHECK:weight']);
      const refused = await decide(ean, 'APPROVED');
      expect([refused.status, refused.body?.code]).toEqual([409, 'BLOCKED']);
      expect(refused.body?.blockers?.map((b) => b.code)).toEqual(['ATTRIBUTE_TO_CHECK']);
      expect(await statusOf(ean)).toBeUndefined();
      await check(ean, 'weight', { state: 'ACCEPTED', expectedEventId: await lastEvent(ean) });
      expect((await decide(ean, 'APPROVED')).status).toBe(200);
    });

    it('a CLEARED check blocks even when the confidence alone would verify the value', async () => {
      const ean = await product(critical(0.95));
      await check(ean, 'weight', { state: 'CLEARED', reason: 'Not on the source', expectedEventId: null });
      expect((await decide(ean, 'APPROVED')).body?.code).toBe('BLOCKED');
    });

    it('0.69 is below the threshold (to check, blocked); 0.70 is verified by rule (approvable)', async () => {
      const below = await product(critical(0.69));
      expect(attrOf(await bundle(below), 'weight').checkState).toBe('TO_CHECK');
      expect((await decide(below, 'APPROVED')).body?.blockers?.map((b) => b.code)).toEqual(['ATTRIBUTE_TO_CHECK']);
      const at = await product(critical(0.7));
      const shown = await bundle(at);
      expect(attrOf(shown, 'weight').checkState).toBe('VERIFIED_BY_RULE');
      expect(shown.body?.blockers).toEqual([]);
      expect((await decide(at, 'APPROVED')).status).toBe(200);
    });
  });

  describe('GET /api/products/:ean/review (the bundle)', () => {
    it('answers 400 for a malformed GTIN', async () => {
      expect((await bundle('12ab')).body?.code).toBe('INVALID_EAN');
    });

    it('carries the attributes with criticality and check state, the blockers, the reasons and the published run', async () => {
      const ean = await product({
        attributes: [
          { code: 'weight', value: '1 kg', confidence: 0.95, evidence: ['https://e.example/w'] },
          { code: 'size', value: 'M', confidence: 0.2, evidence: ['https://e.example/s'] },
          { code: 'color', value: 'red', evidence: [] },
        ],
      });
      await pool.query(
        `INSERT INTO ${R}.publication (ean, run_id, decision_updated_at, published_at) VALUES ($1, 'run-0', NOW(), NOW())`,
        [ean]
      );
      const reply = await bundle(ean);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        ean,
        runId: 'run-1',
        publishedRunId: 'run-0',
        currentUser: 'rita@x.com',
        review: null,
      });
      expect(reply.body?.reasons).toEqual([
        'SOURCE_OUTDATED',
        'WRONG_VARIANT',
        'VALUE_CONTRADICTS_SOURCE',
        'OUT_OF_EDITORIAL_STANDARD',
        'OTHER',
      ]);
      expect(attrOf(reply, 'weight')).toMatchObject({
        criticality: 'CRITICAL',
        checkState: 'VERIFIED_BY_RULE',
        hasEvidence: true,
        value: '1 kg',
      });
      expect(attrOf(reply, 'size')).toMatchObject({ criticality: 'CRITICAL', checkState: 'TO_CHECK' }); // low confidence
      expect(attrOf(reply, 'color')).toMatchObject({
        criticality: 'STANDARD',
        checkState: 'TO_CHECK',
        hasEvidence: false,
      });
      expect(reply.body?.blockers?.map((b) => `${b.code}:${b.target.key}`)).toEqual(['ATTRIBUTE_TO_CHECK:size']);
    });

    it('does not verify by rule an attribute that has a validation issue, and shows an edit as EDITED with its value', async () => {
      const ean = await product({
        attributes: [
          { code: 'weight', value: '1 kg', confidence: 0.95, evidence: ['https://e.example/w'] },
          { code: 'material', value: 'plastic' },
        ],
        issues: [['UNIT_MISMATCH', 'WARNING', 'weight']],
      });
      await override(ean, 'material', { value: 'steel' });
      const reply = await bundle(ean);
      expect(attrOf(reply, 'weight').checkState).toBe('TO_CHECK');
      expect(attrOf(reply, 'material')).toMatchObject({ checkState: 'EDITED', value: 'steel', hasEvidence: false });
    });

    it('shows the decision with whether it still applies, and the latest event', async () => {
      const ean = await product();
      await decide(ean, 'IN_REVIEW');
      const reply = await bundle(ean);
      expect(reply.body?.review).toMatchObject({ status: 'IN_REVIEW', applies: true });
      expect(reply.body?.lastEventId).toBe(await lastEvent(ean));
    });

    it('is still answered for a product without a result: no attributes, NO_CONTENT', async () => {
      const ean = newEan();
      const reply = await bundle(ean);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ attributes: [], runId: null });
      expect(reply.body?.blockers?.map((b) => b.code)).toEqual(['NO_CONTENT']);
    });
  });

  describe('GET /api/products/:ean/published-diff', () => {
    const diff = (ean: string) => call('get', '/api/products/:ean/published-diff', { ean });

    it('answers 400 for a malformed GTIN, and says nothing was published for a product that never was', async () => {
      expect((await diff('12ab')).body?.code).toBe('INVALID_EAN');
      const reply = await diff(await product());
      expect(reply.body).toMatchObject({ publishedRunId: null, publishedAt: null, changes: [] });
    });

    it('lists the edits made since the publication, first before to last after, and flags a newer run', async () => {
      const ean = await product({ attributes: [{ code: 'material', value: 'plastic' }] });
      await override(ean, 'material', { value: 'steel' });
      await pool.query(
        `INSERT INTO ${R}.publication (ean, run_id, decision_updated_at, published_at) VALUES ($1, 'run-0', NOW(), NOW())`,
        [ean]
      );
      await override(ean, 'material', { value: 'titanium' });
      await override(ean, 'material', { value: 'carbon' });
      const reply = await diff(ean);
      expect(reply.body).toMatchObject({ publishedRunId: 'run-0', currentRunId: 'run-1', runChanged: true });
      expect(reply.body?.changes).toEqual([
        {
          attribute: 'material',
          before: 'steel',
          after: 'carbon',
          by: 'rita@x.com',
          at: expect.any(String),
          eventId: expect.stringMatching(/^\d+$/),
        },
      ]);
    });

    it('orders the edits by event number when ids cross a digit boundary: first before, last after', async () => {
      const ean = await product({ attributes: [{ code: 'material', value: 'plastic' }] });
      await pool.query(
        `INSERT INTO ${R}.publication (ean, run_id, decision_updated_at, published_at) VALUES ($1, 'run-0', NOW(), NOW())`,
        [ean]
      );
      await pool.query(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 999997)`);
      await override(ean, 'material', { value: 'steel' }); // 999998
      await override(ean, 'material', { value: 'titanium' }); // 999999
      await override(ean, 'material', { value: 'carbon' }); // 1000000
      const changes = (await diff(ean)).body?.changes as { before: string; after: string; eventId: string }[];
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ before: 'plastic', after: 'carbon', eventId: '1000000' });
    });

    it('splits on the microsecond: an edit 400 µs before the publication, in the same millisecond, is not "since"', async () => {
      const ean = await product({ attributes: [{ code: 'material', value: 'plastic' }, { code: 'color' }] });
      // published at .123900; one edit at .123500 (before it) and one at .123950 (after it): all in millisecond .123
      await pool.query(
        `INSERT INTO ${R}.publication (ean, run_id, decision_updated_at, published_at)
         VALUES ($1, 'run-1', NOW(), TIMESTAMPTZ '2026-12-01 10:00:00.123900+00')`,
        [ean]
      );
      await pool.query(
        `INSERT INTO ${A}.audit_event (product_ean, event_type, field_key, before_value, after_value, actor, created_at)
         VALUES ($1, 'ATTRIBUTE_OVERRIDDEN', 'attribute.material', NULL, 'steel', 'rita@x.com', TIMESTAMPTZ '2026-12-01 10:00:00.123500+00'),
                ($1, 'ATTRIBUTE_OVERRIDDEN', 'attribute.color', NULL, 'red', 'rita@x.com', TIMESTAMPTZ '2026-12-01 10:00:00.123950+00')`,
        [ean]
      );
      const reply = await diff(ean);
      expect((reply.body?.changes as { attribute: string }[]).map((change) => change.attribute)).toEqual(['color']);
    });

    it('uses the AI value as "before" when the first edit after the publication replaced it', async () => {
      const ean = await product({ attributes: [{ code: 'material', value: 'plastic' }] });
      await pool.query(
        `INSERT INTO ${R}.publication (ean, run_id, decision_updated_at, published_at) VALUES ($1, 'run-1', NOW(), NOW())`,
        [ean]
      );
      await override(ean, 'material', { value: 'steel' });
      const reply = await diff(ean);
      expect(reply.body).toMatchObject({ runChanged: false });
      expect((reply.body?.changes as { before: string }[])[0]?.before).toBe('plastic');
    });
  });

  describe('GET /api/review/queue/summary', () => {
    const summary = (headers = RITA) => call('get', '/api/review/queue/summary', {}, { headers });

    it('counts the products owed a decision and resumes at the first one, in catalog order', async () => {
      await pool.query(`TRUNCATE ${V}.products, ${R}.product_enrichment, ${R}.product_attribute`);
      await pool.query(`DELETE FROM ${A}.product_review`);
      const plain = [{ code: 'material' }];
      const b = await product({ title: 'B product', attributes: plain });
      const a = await product({ title: 'A product', attributes: plain });
      const c = await product({ title: 'C product', attributes: plain });
      await decide(c, 'APPROVED');
      const reply = await summary();
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ total: 2, resume: { ean: a, title: 'A product', position: 1, total: 2 } });
      // the person's own last open item wins: they last touched B
      await override(b, 'material', { value: 'blue' });
      const resumed = await summary();
      expect(resumed.body?.resume).toMatchObject({ ean: b, position: 2, total: 2 });
      // someone else resumes at the first of the queue, not at B
      expect((await summary(BIA)).body?.resume).toMatchObject({ ean: a });
    });

    it('resumes at the only product when exactly one is pending', async () => {
      await pool.query(`TRUNCATE ${V}.products, ${R}.product_enrichment, ${R}.product_attribute`);
      const only = await product({ title: 'Only product', attributes: [{ code: 'material' }] });
      const reply = await summary();
      expect(reply.body).toEqual({ total: 1, resume: { ean: only, title: 'Only product', position: 1, total: 1 } });
    });

    it('counts more than two pending products and keeps the catalog position of the one resumed', async () => {
      await pool.query(`TRUNCATE ${V}.products, ${R}.product_enrichment, ${R}.product_attribute`);
      const plain = [{ code: 'material' }];
      const d = await product({ title: 'D product', attributes: plain });
      const a = await product({ title: 'A product', attributes: plain });
      await product({ title: 'C product', attributes: plain });
      await product({ title: 'B product', attributes: plain });
      expect((await summary(BIA)).body).toEqual({
        total: 4,
        resume: { ean: a, title: 'A product', position: 1, total: 4 },
      });
      await override(d, 'material', { value: 'steel' });
      expect((await summary()).body).toEqual({
        total: 4,
        resume: { ean: d, title: 'D product', position: 4, total: 4 },
      });
    });

    it('answers an empty queue with total 0 and no resume', async () => {
      await pool.query(`TRUNCATE ${V}.products, ${R}.product_enrichment, ${R}.product_attribute`);
      const reply = await summary();
      expect(reply.body).toEqual({ total: 0, resume: null });
    });
  });

  describe('named query reject_reasons_by_month', () => {
    it('counts rejections by month, category, attribute and reason', async () => {
      const queries = loadLakebaseQueries(join(process.cwd(), 'config', 'lakebase-queries'), {
        serving: V,
        results: R,
        app: A,
      });
      const query = queries.get('reject_reasons_by_month');
      expect(query, 'config/lakebase-queries/reject_reasons_by_month.sql').toBeDefined();
      await pool.query(`TRUNCATE ${A}.rule_suggestion RESTART IDENTITY`);
      const x = await product();
      const y = await product();
      const z = await product();
      await decide(x, 'REJECTED', {
        reasonCode: 'SOURCE_OUTDATED',
        suggestRule: { scope: 'ATTRIBUTE', attribute: 'color' },
      });
      await decide(y, 'REJECTED', {
        reasonCode: 'SOURCE_OUTDATED',
        suggestRule: { scope: 'ATTRIBUTE', attribute: 'color' },
      });
      await decide(z, 'REJECTED', { reasonCode: 'VALUE_CONTRADICTS_SOURCE' });
      const months = query!.parameters.map(() => '12');
      const result = await runLakebaseQuery({ query: (t, p) => pool.query(t, p) }, query!, months);
      const month = new Date().toISOString().slice(0, 7);
      const mine = result.filter((r) => r.category === 'Cat One');
      expect(mine).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            month,
            category: 'Cat One',
            attribute: 'color',
            reason: 'SOURCE_OUTDATED',
            count: 2,
          }),
          expect.objectContaining({
            month,
            category: 'Cat One',
            attribute: null,
            reason: 'VALUE_CONTRADICTS_SOURCE',
            count: 1,
          }),
        ])
      );
    });
  });
});
