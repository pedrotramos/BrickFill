import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { createAuthz, installAuthz } from '../authz';
import { computeBlockers } from '../blockers';
import { runMigrations } from '../db/migrate';
import { callImageRoute, type ImageReply } from '../images/test-harness';
import type { EnrichmentRun } from '../enrichment-job';
import { currentRun } from '../review-decision';
import { setupCatalogRoutes } from './catalog-routes';
import { setupImageRoutes } from './image-routes';

/**
 * The image API (IMG-5) at route level on a real Postgres: gallery, atomic set, stale, reject/restore, rights, uploads,
 * the file route, and the blockers it feeds. Runs when BRICKFILL_TEST_PG=1 with the discrete BRICKFILL_TEST_PG_* variables
 * (a throwaway database; never a connection URL). No Firecrawl, model or Databricks call: the Volume and the images job
 * are in-memory stand-ins.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');
const fixtureSql = join(process.cwd(), '..', '..', 'scripts', 'dev-fixtures', 'sql');

const as = (email: string, id: string) => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const RITA = as('rita@x.com', 'u-rita');
const BIA = as('bia@x.com', 'u-bia');
const REQ = as('req@x.com', 'u-req');
const ROOT = '/Volumes/main/brickfill/manual_evidence';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pretend-image'),
]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Body {
  code?: string;
  error?: string;
  problem?: string;
  set?: Record<string, unknown>;
  images?: Image[];
  blockers?: { code: string; target?: unknown; messageCode?: string }[];
  conflict?: { latestEventId: string | null };
  [key: string]: unknown;
}
interface Image {
  id: string;
  position: number | null;
  selected: boolean;
  decision: string;
  rejectReason?: string;
  rejectedBy: string | null;
  origin: string;
  status: string;
  rights: { state: string; by?: string; note?: string };
  quality: { verdict: string };
  addedBy: string | null;
  [key: string]: unknown;
}
type Reply = Omit<ImageReply, 'body'> & { body?: Body };

describe.skipIf(!enabled)('image API on Postgres', () => {
  const tag = `bfi_${randomBytes(4).toString('hex')}`;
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
    rights: process.env.IMAGES_REQUIRE_RIGHTS_CLEARED,
  };
  let counter = 0;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const newEan = () => `7${String(Date.now() % 1e6).padStart(6, '0')}${String(++counter).padStart(6, '0')}`;
  const imageId = (n: number) => String(n).padStart(32, 'a').slice(-32);

  // the Volume and the job, in memory
  const volume = new Map<string, Buffer>();
  const uploads: { path: string; overwrite: boolean | undefined }[] = [];
  const started: { jobId: number; parameters: Record<string, string> }[] = [];
  const runs = new Map<number, EnrichmentRun>();
  let nextRun = 900;
  let jobId: number | null = 77;
  let failStart = false;
  const runner = {
    async start(id: number, parameters: Record<string, string>) {
      if (failStart) throw new Error('boom');
      started.push({ jobId: id, parameters });
      const runId = ++nextRun;
      runs.set(runId, { state: 'RUNNING', url: null, message: null });
      return runId;
    },
    async run(runId: number) {
      return runs.get(runId) ?? { state: 'FAILED' as const, url: null, message: null };
    },
  };

  async function product(options: { approved?: boolean; subcategory?: string } = {}) {
    const ean = newEan();
    const sub = options.subcategory ?? 'sub-1';
    await pool.query(
      `INSERT INTO ${V}.products (gtin, product_id, title, brand, department_id, department, category_id, category,
         subcategory_id, subcategory, is_active) VALUES ($1, $1, 'P', 'Acme', 'd-1', 'Dep', 'cat-1', 'Cat', $2, 'Sub', TRUE)`,
      [ean, sub]
    );
    await pool.query(
      `INSERT INTO ${R}.product_enrichment (ean, run_id, status, result_json, created_at, generated_title, department_id,
         category_id, category, subcategory_id, content_profile)
       VALUES ($1, 'run-1', 'OK', '{}', NOW() AT TIME ZONE 'UTC', 'P', 'd-1', 'cat-1', 'Cat', $2, 'default')`,
      [ean, sub]
    );
    await pool.query(
      `INSERT INTO ${R}.product_attribute (run_id, ean, row_id, attribute_code, attribute_name, attribute_value, required,
         applicable, confidence, evidence_urls_json) VALUES ('run-1', $1, 1, 'color', 'color', 'x', FALSE, TRUE, 0.9, '["https://e.com"]')`,
      [ean]
    );
    if (options.approved) {
      await pool.query(
        `INSERT INTO ${A}.product_review (product_ean, status, assignee, notes, updated_by, run_id)
         VALUES ($1, 'APPROVED', 'x', '', 'x', 'run-1')`,
        [ean]
      );
    }
    return ean;
  }

  interface Img {
    n: number;
    verdict?: 'GOOD' | 'CHECK' | 'POOR';
    status?: string;
    selected?: boolean;
    position?: number | null;
    origin?: 'SCRAPED' | 'UPLOADED';
    run?: string;
    normalized?: boolean;
    format?: string;
  }
  /** One row of enrichment.product_image, shaped like the loader writes it. */
  async function image(ean: string, o: Img) {
    const id = imageId(o.n);
    const base = `images/${ean}/${id}`;
    const poor = o.verdict === 'POOR';
    // the images job normalizes every candidate that decoded safely, rejected ones included (a human may restore them)
    const normalized = o.normalized ?? true;
    await pool.query(
      `INSERT INTO ${R}.product_image (ean, image_id, origin, last_seen_run_id, source_url, source_host, page_url, page_title,
         source_tier, discovery, status, auto_reject_reason, width, height, bytes, format, sha256, metrics, verdict,
         verdict_reasons, proposed_selected, proposed_position, treatments, original_path, normalized_path, preview_path, thumb_path)
       VALUES ($1, $2, $3, $4, 'https://cdn.example.com/a.jpg', 'cdn.example.com', 'https://shop.example.com/p', 'Page', 1,
         'JSON_LD', $5, $6, 1200, 1200, 5000, $7, $8, '{"sharpness": 40}', $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        ean,
        id,
        o.origin ?? 'SCRAPED',
        (o.origin ?? 'SCRAPED') === 'UPLOADED' ? null : (o.run ?? 'run-1'),
        o.status ?? (poor ? 'AUTO_REJECTED' : 'NORMALIZED'),
        poor ? 'IMG_TOO_SMALL' : null,
        o.format ?? 'JPEG',
        sha(Buffer.from(`${ean}${o.n}`)),
        o.verdict ?? 'GOOD',
        poor ? ['IMG_TOO_SMALL'] : [],
        o.selected ?? false,
        o.position ?? null,
        normalized ? ['CROP', 'BACKGROUND_WHITE'] : [],
        `${base}/original.jpg`,
        normalized ? `${base}/normalized.jpg` : null,
        `${base}/preview.jpg`,
        `${base}/thumb.jpg`,
      ]
    );
    for (const name of ['original.jpg', 'normalized.jpg', 'preview.jpg', 'thumb.jpg']) {
      volume.set(`${base}/${name}`, Buffer.from(`${ean}/${o.n}/${name}`));
    }
    return id;
  }
  /** A gallery: images 1 and 2 proposed as the set (cover first), 3 a CHECK, 4 a POOR the agent rejected. */
  async function gallery(ean: string, withSet = true, base = 0) {
    const n = (i: number) => base + i;
    await image(ean, { n: n(1), selected: true, position: 1 });
    await image(ean, { n: n(2), selected: true, position: 2 });
    await image(ean, { n: n(3), verdict: 'CHECK' });
    await image(ean, { n: n(4), verdict: 'POOR' });
    if (withSet) {
      await pool.query(
        `INSERT INTO ${R}.product_image_set (ean, run_id, consistency_score, selected_count, outliers, rules, pipeline_version, created_at)
         VALUES ($1, 'run-1', 91, 2, '[]', '{}', 'test', NOW())`,
        [ean]
      );
    }
    return [1, 2, 3, 4].map((i) => imageId(n(i)));
  }

  async function call(
    method: string,
    path: string,
    params: Record<string, string>,
    options: { headers?: Record<string, string>; body?: unknown; bytes?: Buffer } = {}
  ): Promise<Reply> {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return (await callImageRoute(route.handlers, {
      headers: options.headers ?? RITA,
      body: options.body,
      bytes: options.bytes,
      params,
    })) as Reply;
  }
  const list = (ean: string, headers: Record<string, string> = RITA) =>
    call('get', '/api/products/:ean/images', { ean }, { headers });
  const lastEvent = async (ean: string) =>
    ((await rows(`SELECT MAX(id)::text AS id FROM ${A}.audit_event WHERE product_ean = $1`, [ean]))[0]?.id ?? null) as
      | string
      | null;
  const putSet = async (
    ean: string,
    items: { id: string; selected: boolean; position: number | null }[],
    extra: Record<string, unknown> = {},
    headers = RITA
  ) =>
    call(
      'put',
      '/api/products/:ean/images/set',
      { ean },
      { headers, body: { items, confirm: false, expectedEventId: await lastEvent(ean), ...extra } }
    );
  const reject = (ean: string, id: string, body: unknown, headers = RITA) =>
    call('post', '/api/products/:ean/images/:id/reject', { ean, id }, { headers, body });
  const restore = (ean: string, id: string, body: unknown, headers = RITA) =>
    call('post', '/api/products/:ean/images/:id/restore', { ean, id }, { headers, body });
  const rights = (ean: string, id: string, body: unknown, headers = RITA) =>
    call('put', '/api/products/:ean/images/:id/rights', { ean, id }, { headers, body });
  const upload = (ean: string, bytes: Buffer, headers = RITA) =>
    call('post', '/api/products/:ean/images/uploads', { ean }, { headers, bytes });
  const file_ = (ean: string, id: string, variant: string, headers: Record<string, string> = RITA) =>
    call('get', '/api/products/:ean/images/:id/file/:variant', { ean, id, variant }, { headers });
  const events = (ean: string, type: string) =>
    rows(`SELECT * FROM ${A}.audit_event WHERE product_ean = $1 AND event_type = $2 ORDER BY id`, [ean, type]);
  const byId = (reply: Reply, id: string): Image => {
    const found = (reply.body?.images ?? []).find((item) => item.id === id);
    if (!found) throw new Error(`image ${id} is not in the answer`);
    return found;
  };
  const blockersOf = async (ean: string) => {
    const run = await currentRun(pool, R, ean);
    return (await computeBlockers(pool, { S: A, results: R }, ean, run, { approver: 'rita@x.com' })).blockers.map(
      (b) => b.code
    );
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
    await runMigrations(pool, { directory: migrationsDir, schemas });
    for (const name of ['serving_baseline.sql', 'results_baseline.sql']) {
      await pool.query(
        readFileSync(join(fixtureSql, name), 'utf8')
          .replace(/\{\{results\}\}/g, R)
          .replace(/\{\{serving\}\}/g, V)
          .replace(/\{\{app\}\}/g, A)
      );
    }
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
         ('rita@x.com', '{REVIEWER}', 't'), ('bia@x.com', '{REVIEWER}', 't'), ('req@x.com', '{REQUESTER}', 't')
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
    const manualVolume = {
      exists: async (path: string) => volume.has(path),
      upload: async (path: string, content: Buffer, options?: { overwrite?: boolean }) => {
        uploads.push({ path, overwrite: options?.overwrite });
        volume.set(path, content);
      },
    };
    await setupCatalogRoutes(appkit as never, { root: ROOT, volume: () => manualVolume } as never);
    await setupImageRoutes(
      appkit as never,
      {
        files: { read: async (path: string) => volume.get(path) },
        manualEvidence: { root: ROOT, volume: () => manualVolume } as never,
        job: {
          get jobId() {
            return jobId;
          },
          runner,
        },
      } as never
    );
    routes = recorded;
  });
  afterAll(async () => {
    for (const [variable, value] of [
      ['LAKEBASE_APP_SCHEMA', envBefore.app],
      ['LAKEBASE_RESULTS_SCHEMA', envBefore.results],
      ['LAKEBASE_SYNC_SCHEMA', envBefore.serving],
      ['IMAGES_REQUIRE_RIGHTS_CLEARED', envBefore.rights],
    ] as const) {
      if (value === undefined) delete process.env[variable];
      else process.env[variable] = value;
    }
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${R}, ${V} CASCADE`);
    await pool.end();
  });
  beforeEach(async () => {
    uploads.length = 0;
    started.length = 0;
    jobId = 77;
    failStart = false;
    await pool.query(`DELETE FROM ${A}.category_settings`);
  });

  describe('migration 060_images', () => {
    it('creates the three app tables, is safe to run again, and refuses values outside the vocabularies', async () => {
      const again = await runMigrations(pool, { directory: migrationsDir, schemas });
      expect(again.applied).toEqual([]);
      expect(again.skipped).toContain('060_images');
      for (const table of ['image_decision', 'image_set_confirmation', 'image_upload']) {
        expect((await rows(`SELECT to_regclass($1) IS NOT NULL AS found`, [`${A}.${table}`]))[0]?.found, table).toBe(
          true
        );
      }
      await expect(
        pool.query(
          `INSERT INTO ${A}.image_decision (product_ean, image_id, selected, reject_reason, updated_by) VALUES ('1', 'a', FALSE, 'BORING', 'm')`
        )
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.image_decision (product_ean, image_id, selected, rights_state, updated_by) VALUES ('1', 'a', FALSE, 'MAYBE', 'm')`
        )
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.image_upload (product_ean, image_id, original_path, created_by, state) VALUES ('1', 'a', 'p', 'm', 'LOST')`
        )
      ).rejects.toThrow();
    });
  });

  describe('GET /api/products/:ean/images', () => {
    it('is empty for a product with no images, and says nothing is confirmed or processing', async () => {
      const ean = await product();
      const reply = await list(ean);
      expect(reply.status).toBe(200);
      expect(reply.body?.images).toEqual([]);
      expect(reply.body?.set).toMatchObject({
        selectedCount: 0,
        confirmed: false,
        processing: false,
        required: false,
        recommendedMin: 3,
        recommendedMax: 5,
      });
    });

    it('returns the proposal as the set: the DTO of design 4.10, without any storage path', async () => {
      const ean = await product();
      const ids = await gallery(ean);
      const reply = await list(ean);
      expect(reply.status).toBe(200);
      expect(reply.body?.set).toMatchObject({
        consistencyScore: 91,
        selectedCount: 2,
        confirmed: false,
        processing: false,
      });
      const [first, second, check, poor] = ids.map((id) => byId(reply, id));
      expect(first).toMatchObject({
        position: 1,
        selected: true,
        decision: 'AUTO',
        origin: 'SCRAPED',
        status: 'READY',
        rejectedBy: null,
        rights: { state: 'NOT_CHECKED' },
        quality: { verdict: 'GOOD' },
        source: { host: 'cdn.example.com', tier: 1 },
        original: { width: 1200, height: 1200, format: 'JPEG' },
        normalized: { treatments: ['CROP', 'BACKGROUND_WHITE'] },
      });
      expect(second).toMatchObject({ position: 2, selected: true });
      expect(check).toMatchObject({ selected: false, position: null, decision: 'AUTO', quality: { verdict: 'CHECK' } });
      expect(poor).toMatchObject({
        selected: false,
        decision: 'REJECTED',
        rejectedBy: 'AGENT',
        rejectReason: 'IMG_TOO_SMALL',
      });
      const text = JSON.stringify(reply.body);
      expect(text).not.toContain('images/' + ean);
      expect(text).not.toContain('original_path');
      expect(reply.body?.images?.map((i) => i.id)).toEqual(ids);
    });

    it('shows only the images of the current run, plus every upload', async () => {
      const ean = await product();
      await image(ean, { n: 1, selected: true, position: 1 });
      await image(ean, { n: 2, run: 'run-0', selected: true, position: 2 });
      await image(ean, { n: 3, origin: 'UPLOADED' });
      const reply = await list(ean);
      expect(reply.body?.images?.map((i) => i.id).sort()).toEqual([imageId(1), imageId(3)].sort());
    });

    it('follows images.* rules saved for the product category (max images, required)', async () => {
      const ean = await product();
      await gallery(ean);
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, scope_name, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', 'Cat', '{"images_max_images": 3, "images_required": false}', 't', 't')`
      );
      expect((await list(ean)).body?.set).toMatchObject({ recommendedMax: 3, required: false });
    });

    it('is readable by everyone with catalog.read, and needs an identified user', async () => {
      const ean = await product();
      expect((await list(ean, REQ)).status).toBe(200);
      expect((await list(ean, {})).status).toBe(401);
      expect((await call('get', '/api/products/:ean/images', { ean: 'abc' })).status).toBe(400);
    });
  });

  describe('PUT /api/products/:ean/images/set', () => {
    it('saves selection, order and cover atomically, writes IMAGE_SET_SAVED and the confirmation', async () => {
      const ean = await product();
      const [a, b, c] = await gallery(ean);
      const before = await lastEvent(ean);
      const reply = await putSet(
        ean,
        [
          { id: c!, selected: true, position: 1 },
          { id: a!, selected: true, position: 2 },
          { id: b!, selected: false, position: null },
        ],
        { confirm: true }
      );
      expect(reply.status).toBe(200);
      expect(reply.body?.set).toMatchObject({ confirmed: true, selectedCount: 2 });
      expect(byId(reply, c!)).toMatchObject({ position: 1, selected: true, decision: 'PICKED' });
      expect(byId(reply, a!)).toMatchObject({ position: 2, selected: true, decision: 'PICKED' });
      expect(byId(reply, b!)).toMatchObject({ selected: false, position: null });
      const saved = await events(ean, 'IMAGE_SET_SAVED');
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ actor: 'rita@x.com', actor_id: 'u-rita' });
      expect(Number(saved[0]!.id)).toBeGreaterThan(Number(before));
      const confirmation = (await rows(`SELECT * FROM ${A}.image_set_confirmation WHERE product_ean = $1`, [ean]))[0]!;
      expect(confirmation).toMatchObject({ run_id: 'run-1', confirmed_by: 'rita@x.com' });
      expect(String(confirmation.event_id)).toBe(String(saved[0]!.id));
      // the answer carries the new event id so the page can save again
      expect((await list(ean)).body?.set).toMatchObject({ lastEventId: String(saved[0]!.id), confirmed: true });
    });

    it('saving without confirm leaves the set unconfirmed, even if it was confirmed before', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }], { confirm: true });
      expect((await list(ean)).body?.set).toMatchObject({ confirmed: true });
      const reply = await putSet(ean, [{ id: b!, selected: true, position: 2 }], { confirm: false });
      expect(reply.status).toBe(200);
      expect(reply.body?.set).toMatchObject({ confirmed: false });
      expect(await rows(`SELECT 1 FROM ${A}.image_set_confirmation WHERE product_ean = $1`, [ean])).toHaveLength(0);
    });

    it('answers 409 IMAGE_SET_STALE with the conflict when the product changed since the page was loaded', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      const stale = await lastEvent(ean);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }]);
      const reply = await putSet(ean, [{ id: b!, selected: true, position: 1 }], { expectedEventId: stale });
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({ code: 'IMAGE_SET_STALE', conflict: { latestEventId: await lastEvent(ean) } });
      expect(byId(await list(ean), b!)).toMatchObject({ position: 2 }); // untouched
    });

    it('the stale answer names the newest event by number (not by text), so retrying with it succeeds', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      // ids that cross a digit boundary: as text '99999' sorts after '100000', as a number it is the older one
      await rows(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 99998)`);
      const stale = await lastEvent(ean);
      expect((await putSet(ean, [{ id: a!, selected: true, position: 1 }])).status).toBe(200);
      expect(
        (
          await putSet(ean, [
            { id: b!, selected: true, position: 1 },
            { id: a!, selected: true, position: 2 },
          ])
        ).status
      ).toBe(200);
      const newest = await lastEvent(ean);
      expect(Number(newest)).toBeGreaterThanOrEqual(100000);
      expect((await list(ean)).body?.set).toMatchObject({ lastEventId: newest });

      const mine = [
        { id: a!, selected: true, position: 1 },
        { id: b!, selected: true, position: 2 },
      ];
      const refused = await putSet(ean, mine, { expectedEventId: stale });
      expect(refused.status).toBe(409);
      expect(refused.body?.conflict?.latestEventId).toBe(newest);
      const retried = await putSet(ean, mine, { expectedEventId: refused.body?.conflict?.latestEventId });
      expect(retried.status).toBe(200);
    });

    it('a decision on an image that cannot take it answers with the same newest event as the gallery', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      await rows(`SELECT setval(pg_get_serial_sequence('${A}.audit_event', 'id'), 999998)`);
      expect((await putSet(ean, [{ id: a!, selected: true, position: 1 }])).status).toBe(200);
      expect((await putSet(ean, [{ id: a!, selected: true, position: 1 }])).status).toBe(200);
      // restoring an image that is not rejected is a conflict (IMAGE_NOT_REJECTED): it carries the newest event too
      const reply = await restore(ean, a!, { reason: 'It is fine' });
      expect(reply.status).toBe(409);
      expect(reply.body?.conflict?.latestEventId).toBe((await list(ean)).body?.set?.lastEventId);
    });

    it('two saves of the same page: exactly one wins', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      const expectedEventId = await lastEvent(ean);
      const [one, two] = await Promise.all([
        putSet(
          ean,
          [
            { id: a!, selected: true, position: 1 },
            { id: b!, selected: true, position: 2 },
          ],
          { expectedEventId }
        ),
        putSet(
          ean,
          [
            { id: b!, selected: true, position: 1 },
            { id: a!, selected: true, position: 2 },
          ],
          { expectedEventId }
        ),
      ]);
      expect([one.status, two.status].sort()).toEqual([200, 409]);
      expect(await events(ean, 'IMAGE_SET_SAVED')).toHaveLength(1);
    });

    it('refuses a set without a cover, with gaps, over the maximum, or with images that cannot be selected, and changes nothing', async () => {
      const ean = await product();
      const [a, b, c, poor] = await gallery(ean);
      const bad: { items: { id: string; selected: boolean; position: number | null }[]; problem: string }[] = [
        {
          items: [
            { id: a!, selected: true, position: 2 },
            { id: b!, selected: true, position: 3 },
          ],
          problem: 'COVER_REQUIRED',
        },
        {
          items: [
            { id: a!, selected: true, position: 1 },
            { id: b!, selected: true, position: 1 },
          ],
          problem: 'POSITIONS_NOT_CONTIGUOUS',
        },
        {
          items: [
            { id: a!, selected: true, position: 1 },
            { id: b!, selected: true, position: 3 },
          ],
          problem: 'POSITIONS_NOT_CONTIGUOUS',
        },
        { items: [{ id: c!, selected: false, position: 4 }], problem: 'UNSELECTED_HAS_POSITION' },
        { items: [{ id: poor!, selected: true, position: 3 }], problem: 'NOT_SELECTABLE' },
        { items: [{ id: imageId(99), selected: true, position: 3 }], problem: 'UNKNOWN_IMAGE' },
        {
          items: [
            { id: a!, selected: true, position: 1 },
            { id: a!, selected: false, position: null },
          ],
          problem: 'DUPLICATE_ID',
        },
      ];
      for (const { items, problem } of bad) {
        const reply = await putSet(ean, items);
        expect(reply.status, problem).toBe(400);
        expect(reply.body, problem).toMatchObject({ code: 'IMAGE_SET_INVALID', problem });
      }
      expect(await rows(`SELECT 1 FROM ${A}.image_decision WHERE product_ean = $1`, [ean])).toHaveLength(0);
      expect(await events(ean, 'IMAGE_SET_SAVED')).toHaveLength(0);
      // over the maximum: 3 allowed by the category, 4 selected
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', '{"images_max_images": 2}', 't', 't')`
      );
      await image(ean, { n: 5 });
      const reply = await putSet(ean, [
        { id: a!, selected: true, position: 1 },
        { id: b!, selected: true, position: 2 },
        { id: imageId(5), selected: true, position: 3 },
      ]);
      expect(reply.body).toMatchObject({ code: 'IMAGE_SET_INVALID', problem: 'TOO_MANY' });
    });

    it('does not accept the image of another product, and malformed bodies are 400', async () => {
      const ean = await product();
      const other = await product();
      await gallery(ean);
      const [foreign] = await gallery(other, true, 10);
      expect((await putSet(ean, [{ id: foreign!, selected: true, position: 1 }])).body).toMatchObject({
        problem: 'UNKNOWN_IMAGE',
      });
      for (const body of [
        null,
        {},
        { items: 'x', confirm: false },
        { items: [{ id: 1 }], confirm: false },
        { items: [], confirm: 'yes' },
      ]) {
        const reply = await call('put', '/api/products/:ean/images/set', { ean }, { body });
        expect(reply.status, JSON.stringify(body)).toBe(400);
      }
    });

    it('reopens an approved product (the images changed after the approval)', async () => {
      const ean = await product({ approved: true });
      const [a] = await gallery(ean);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }]);
      expect((await rows(`SELECT status FROM ${A}.product_review WHERE product_ean = $1`, [ean]))[0]?.status).toBe(
        'IN_REVIEW'
      );
      expect(await events(ean, 'REVIEW_REOPENED')).toHaveLength(1);
    });

    it('needs review.act', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      expect((await putSet(ean, [{ id: a!, selected: true, position: 1 }], {}, REQ)).status).toBe(403);
    });
  });

  describe('reject and restore', () => {
    it('a rejection needs a reason code, and OTHER needs a note', async () => {
      const ean = await product();
      const [, , check] = await gallery(ean);
      for (const body of [{}, { reasonCode: 'NOPE' }, { reasonCode: 'OTHER' }, { reasonCode: 'OTHER', note: ' ' }]) {
        const reply = await reject(ean, check!, body);
        expect(reply.status, JSON.stringify(body)).toBe(400);
        expect(reply.body?.code).toBe('REASON_REQUIRED');
      }
      expect(await rows(`SELECT 1 FROM ${A}.image_decision WHERE product_ean = $1`, [ean])).toHaveLength(0);
    });

    it('rejects an image, audits it with the reason code, and keeps the reviewer on the DTO', async () => {
      const ean = await product();
      const [, , check] = await gallery(ean);
      const reply = await reject(ean, check!, { reasonCode: 'OTHER', note: 'shows a competitor' });
      expect(reply.status).toBe(200);
      expect(byId(reply, check!)).toMatchObject({
        decision: 'REJECTED',
        rejectReason: 'OTHER',
        rejectedBy: 'rita@x.com',
        selected: false,
        position: null,
      });
      const [event] = await events(ean, 'IMAGE_REJECTED');
      expect(event).toMatchObject({
        reason_code: 'OTHER',
        reason: 'shows a competitor',
        actor: 'rita@x.com',
        object_kind: 'IMAGE',
        object_id: check,
      });
    });

    it('rejecting the selected cover renumbers the rest and asks for a new confirmation', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      await putSet(
        ean,
        [
          { id: a!, selected: true, position: 1 },
          { id: b!, selected: true, position: 2 },
        ],
        { confirm: true }
      );
      const reply = await reject(ean, a!, { reasonCode: 'WATERMARK' });
      expect(reply.status).toBe(200);
      expect(byId(reply, b!)).toMatchObject({ selected: true, position: 1 });
      expect(reply.body?.set).toMatchObject({ confirmed: false, selectedCount: 1 });
    });

    it('rejecting an image that is not in the set leaves the confirmation alone', async () => {
      const ean = await product();
      const [a, , check] = await gallery(ean);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }], { confirm: true });
      expect((await reject(ean, check!, { reasonCode: 'POOR_BACKGROUND_OR_CROP' })).body?.set).toMatchObject({
        confirmed: true,
      });
    });

    it('restoring needs a reason; the image comes back unselected and the event is audited', async () => {
      const ean = await product();
      const [, , , poor] = await gallery(ean);
      for (const body of [{}, { reason: '' }, { reason: 'ab' }]) {
        expect((await restore(ean, poor!, body)).status, JSON.stringify(body)).toBe(400);
      }
      const reply = await restore(ean, poor!, { reason: 'the crop is fine after all' });
      expect(reply.status).toBe(200);
      expect(byId(reply, poor!)).toMatchObject({ selected: false, decision: 'PICKED' });
      expect(byId(reply, poor!).rejectReason).toBeUndefined();
      const [event] = await events(ean, 'IMAGE_RESTORED');
      expect(event).toMatchObject({ reason: 'the crop is fine after all', actor: 'rita@x.com' });
    });

    it('cannot restore what is not rejected (409), and 404 for an image of another product', async () => {
      const ean = await product();
      const other = await product();
      const [a] = await gallery(ean);
      const [foreign] = await gallery(other, true, 10);
      expect((await restore(ean, a!, { reason: 'because' })).status).toBe(409);
      expect((await restore(ean, a!, { reason: 'because' })).body?.code).toBe('IMAGE_NOT_REJECTED');
      expect((await reject(ean, foreign!, { reasonCode: 'WATERMARK' })).status).toBe(404);
      expect((await restore(ean, foreign!, { reason: 'because' })).status).toBe(404);
      expect((await rights(ean, foreign!, { state: 'CLEARED' })).status).toBe(404);
    });

    it('a restored image can be selected again (every decoded candidate has a rendition)', async () => {
      const ean = await product();
      const [, , check] = await gallery(ean);
      await reject(ean, check!, { reasonCode: 'WRONG_PRODUCT' });
      expect((await putSet(ean, [{ id: check!, selected: true, position: 3 }])).body?.problem).toBe('NOT_SELECTABLE');
      await restore(ean, check!, { reason: 'looks good to me' });
      const ok = await putSet(ean, [{ id: check!, selected: true, position: 3 }]);
      expect(ok.status).toBe(200);
    });

    it('restoring what the agent rejected makes it selectable, and publishable only after the human confirms the set', async () => {
      const ean = await product();
      const [a, b, , poor] = await gallery(ean);
      await putSet(
        ean,
        [
          { id: a!, selected: true, position: 1 },
          { id: b!, selected: false, position: null },
        ],
        { confirm: true }
      );
      expect(await blockersOf(ean)).toEqual([]);
      expect(byId(await list(ean), poor!)).toMatchObject({
        decision: 'REJECTED',
        rejectedBy: 'AGENT',
        selected: false,
      });
      expect((await putSet(ean, [{ id: poor!, selected: true, position: 2 }])).body?.problem).toBe('NOT_SELECTABLE');
      const restored = await restore(ean, poor!, { reason: 'the crop is fine after all' });
      expect(restored.status).toBe(200);
      expect(byId(restored, poor!)).toMatchObject({
        selected: false,
        decision: 'PICKED',
        normalized: expect.anything(),
      });
      expect(byId(restored, poor!).quality.verdict).toBe('POOR'); // the agent's opinion stays on record
      const saved = await putSet(ean, [{ id: poor!, selected: true, position: 2 }]);
      expect(saved.status).toBe(200);
      expect(saved.body?.set).toMatchObject({ confirmed: false, selectedCount: 2 });
      expect(await blockersOf(ean)).toEqual(['IMAGES_NOT_CONFIRMED']);
      await putSet(ean, [{ id: poor!, selected: true, position: 2 }], { confirm: true });
      expect(await blockersOf(ean)).toEqual([]);
    });
  });

  describe('rights', () => {
    it('records who and when, audits the change with before and after', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      const reply = await rights(ean, a!, { state: 'FLAGGED', note: 'the photographer objects' });
      expect(reply.status).toBe(200);
      expect(byId(reply, a!).rights).toMatchObject({
        state: 'FLAGGED',
        by: 'rita@x.com',
        note: 'the photographer objects',
      });
      const [event] = await events(ean, 'IMAGE_RIGHTS_CHANGED');
      expect(event).toMatchObject({
        before_value: 'NOT_CHECKED',
        after_value: 'FLAGGED',
        reason: 'the photographer objects',
        object_id: a,
      });
      await rights(ean, a!, { state: 'CLEARED' });
      expect((await events(ean, 'IMAGE_RIGHTS_CHANGED'))[1]).toMatchObject({
        before_value: 'FLAGGED',
        after_value: 'CLEARED',
      });
    });

    it('keeps the selection and order of an image it had only as a proposal', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      await rights(ean, b!, { state: 'CLEARED' });
      const reply = await list(ean);
      expect(byId(reply, a!)).toMatchObject({ position: 1, selected: true });
      expect(byId(reply, b!)).toMatchObject({ position: 2, selected: true, rights: { state: 'CLEARED' } });
    });

    it('a rights-only change freezes the proposal into a decision: the image reads PICKED and the cover invariant holds', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      expect(byId(await list(ean), b!).decision).toBe('AUTO');
      const reply = await rights(ean, b!, { state: 'CLEARED' });
      expect(byId(reply, b!)).toMatchObject({ decision: 'PICKED', selected: true, position: 2 });
      expect(byId(reply, a!)).toMatchObject({ decision: 'AUTO', selected: true, position: 1 });
      const selected = (reply.body?.images ?? []).filter((i) => i.selected).map((i) => i.position);
      expect(selected).toEqual([1, 2]); // exactly one cover, contiguous
      expect(
        (
          await putSet(ean, [
            { id: a!, selected: true, position: 1 },
            { id: b!, selected: true, position: 2 },
          ])
        ).status
      ).toBe(200);
    });

    it('a rights-only change does not bypass the required restore reason for an agent-rejected image', async () => {
      const ean = await product();
      const [, , , poor] = await gallery(ean);
      const reply = await rights(ean, poor!, { state: 'CLEARED', note: 'the supplier cleared it' });
      expect(reply.status).toBe(200);
      expect(byId(reply, poor!)).toMatchObject({
        decision: 'REJECTED',
        rejectedBy: 'AGENT',
        selected: false,
        position: null,
        rights: { state: 'CLEARED', by: 'rita@x.com' },
      });
      const select = await putSet(ean, [{ id: poor!, selected: true, position: 3 }]);
      expect(select.status).toBe(400);
      expect(select.body).toMatchObject({ code: 'IMAGE_SET_INVALID', problem: 'NOT_SELECTABLE' });
      // the restore endpoint, with its reason, is the only way back
      expect((await restore(ean, poor!, { reason: 'the crop is fine after all' })).status).toBe(200);
      expect((await putSet(ean, [{ id: poor!, selected: true, position: 3 }])).status).toBe(200);
      expect(byId(await list(ean), poor!).rights).toMatchObject({ state: 'CLEARED' }); // the rights survived
    });

    it('a rights-only change leaves every other image exactly as it was (selection, order, rejection)', async () => {
      const ean = await product();
      const ids = await gallery(ean);
      const snapshot = async () =>
        (await list(ean)).body?.images?.map((i) => [i.id, i.selected, i.position, i.decision, i.rejectedBy]);
      const before = await snapshot();
      for (const id of ids) await rights(ean, id, { state: 'FLAGGED' });
      const after = await snapshot();
      // only the images the agent had proposed move from AUTO to PICKED; nothing else about them changes
      expect(after?.map(([id, selected, position, , rejectedBy]) => [id, selected, position, rejectedBy])).toEqual(
        before?.map(([id, selected, position, , rejectedBy]) => [id, selected, position, rejectedBy])
      );
    });

    it('refuses a state outside the list and a note that is too long', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      for (const body of [{}, { state: 'MAYBE' }, { state: 'CLEARED', note: 'x'.repeat(501) }]) {
        expect((await rights(ean, a!, body)).status, JSON.stringify(body)).toBe(400);
      }
    });

    it('a FLAGGED image does not count towards the publishable set', async () => {
      const ean = await product();
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', '{"images_required": true, "images_min_images": 1}', 't', 't')`
      );
      const [a, b] = await gallery(ean);
      await putSet(
        ean,
        [
          { id: a!, selected: true, position: 1 },
          { id: b!, selected: false, position: null },
        ],
        { confirm: true }
      );
      expect(await blockersOf(ean)).toEqual([]);
      await rights(ean, a!, { state: 'FLAGGED' });
      expect(await blockersOf(ean)).toContain('IMAGES_BELOW_MINIMUM');
    });
  });

  describe('uploads', () => {
    it('stores the original content-addressed, queues the job and answers PROCESSING', async () => {
      const ean = await product();
      await gallery(ean);
      const reply = await upload(ean, PNG);
      expect(reply.status).toBe(202);
      const id = sha(PNG).slice(0, 32);
      expect(reply.body).toEqual({ imageId: id, status: 'PROCESSING' });
      expect(uploads).toEqual([{ path: `${ROOT}/manual/${ean}/images/${sha(PNG)}.png`, overwrite: false }]);
      expect(started).toEqual([{ jobId: 77, parameters: { mode: 'uploads', ean } }]);
      const [row] = await rows(`SELECT * FROM ${A}.image_upload WHERE product_ean = $1`, [ean]);
      expect(row).toMatchObject({
        image_id: id,
        state: 'PROCESSING',
        created_by: 'rita@x.com',
        original_path: `manual/${ean}/images/${sha(PNG)}.png`,
      });
      expect(Number(row!.job_run_id)).toBeGreaterThan(900);
      expect(await events(ean, 'IMAGE_UPLOADED')).toHaveLength(1);
      const gallery1 = await list(ean);
      expect(byId(gallery1, id)).toMatchObject({ status: 'PROCESSING', origin: 'UPLOADED', addedBy: 'rita@x.com' });
      expect(gallery1.body?.set).toMatchObject({ processing: true });
      expect(await blockersOf(ean)).toContain('IMAGE_PROCESSING');
    });

    it('the same bytes again are idempotent: no second file, no second job', async () => {
      const ean = await product();
      await upload(ean, PNG);
      const again = await upload(ean, PNG);
      expect(again.status).toBe(202);
      expect(again.body).toEqual({ imageId: sha(PNG).slice(0, 32), status: 'PROCESSING' });
      expect(started).toHaveLength(1);
      expect(await rows(`SELECT 1 FROM ${A}.image_upload WHERE product_ean = $1`, [ean])).toHaveLength(1);
    });

    it('the job writes the row: the upload is READY, and no longer blocks the approval', async () => {
      const ean = await product();
      await upload(ean, PNG);
      const id = sha(PNG).slice(0, 32);
      await pool.query(`INSERT INTO ${R}.product_image_set (ean, run_id, selected_count) VALUES ($1, 'run-1', 0)`, [
        ean,
      ]);
      await pool.query(
        `INSERT INTO ${R}.product_image (ean, image_id, origin, status, width, height, format, sha256, verdict,
           original_path, normalized_path, preview_path, thumb_path)
         VALUES ($1, $2, 'UPLOADED', 'NORMALIZED', 2000, 2000, 'PNG', $3, 'GOOD', $4, $5, $6, $7)`,
        [
          ean,
          id,
          sha(PNG),
          `images/${ean}/${id}/original.png`,
          `images/${ean}/${id}/normalized.jpg`,
          `images/${ean}/${id}/preview.jpg`,
          `images/${ean}/${id}/thumb.jpg`,
        ]
      );
      const reply = await list(ean);
      expect(byId(reply, id)).toMatchObject({ status: 'READY', origin: 'UPLOADED', addedBy: 'rita@x.com' });
      expect(reply.body?.set).toMatchObject({ processing: false });
      expect(await blockersOf(ean)).not.toContain('IMAGE_PROCESSING');
    });

    it('a job run that ended without a row makes the upload FAILED (and stops blocking)', async () => {
      const ean = await product();
      await upload(ean, PNG);
      const id = sha(PNG).slice(0, 32);
      const runId = Number(
        (await rows(`SELECT job_run_id FROM ${A}.image_upload WHERE product_ean = $1`, [ean]))[0]!.job_run_id
      );
      runs.set(runId, { state: 'FAILED', url: null, message: null });
      const reply = await list(ean);
      expect(byId(reply, id)).toMatchObject({ status: 'FAILED' });
      expect((await rows(`SELECT state FROM ${A}.image_upload WHERE product_ean = $1`, [ean]))[0]?.state).toBe(
        'FAILED'
      );
      expect(await blockersOf(ean)).not.toContain('IMAGE_PROCESSING');
      // the same image can be sent again: the job is queued again
      expect((await upload(ean, PNG)).status).toBe(202);
      expect(started).toHaveLength(2);
    });

    it('refuses what is not a PNG, JPEG or WebP by its bytes (the declared type is never trusted)', async () => {
      const ean = await product();
      for (const bytes of [
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        Buffer.from('GIF89a....'),
        Buffer.from('%PDF-1.7'),
        Buffer.alloc(0),
      ]) {
        const reply = await call(
          'post',
          '/api/products/:ean/images/uploads',
          { ean },
          { headers: { ...RITA, 'content-type': 'image/png' }, bytes }
        );
        expect(reply.status).toBe(415);
        expect(reply.body?.code).toBe('UNSUPPORTED_IMAGE_TYPE');
      }
      expect(uploads).toEqual([]);
      expect(started).toEqual([]);
    });

    it('refuses more than 10 MB', async () => {
      const ean = await product();
      const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
      const reply = await upload(ean, big);
      expect(reply.status).toBe(413);
      expect(reply.body?.code).toBe('SCREENSHOT_TOO_LARGE');
      expect(uploads).toEqual([]);
    });

    it('is closed when the images job is not configured, and marks the upload FAILED when the job cannot start', async () => {
      const ean = await product();
      jobId = null;
      const closed = await upload(ean, PNG);
      expect(closed.status).toBe(503);
      expect(closed.body?.code).toBe('IMAGES_JOB_DISABLED');
      expect(uploads).toEqual([]);
      jobId = 77;
      failStart = true;
      const failed = await upload(ean, PNG);
      expect(failed.status).toBe(502);
      expect(failed.body?.code).toBe('IMAGE_UPLOAD_FAILED');
      expect((await rows(`SELECT state FROM ${A}.image_upload WHERE product_ean = $1`, [ean]))[0]?.state).toBe(
        'FAILED'
      );
    });

    it('needs review.act and a valid product', async () => {
      const ean = await product();
      expect((await upload(ean, PNG, REQ)).status).toBe(403);
      expect((await call('post', '/api/products/:ean/images/uploads', { ean: 'x' }, { bytes: PNG })).status).toBe(400);
    });
  });

  describe('GET /api/products/:ean/images/:id/file/:variant', () => {
    it('streams the stored file with a fixed content type, nosniff, sandbox, immutable cache and an ETag', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      const reply = await file_(ean, a!, 'thumb');
      expect(reply.status).toBe(200);
      expect(reply.bytes).toEqual(Buffer.from(`${ean}/1/thumb.jpg`));
      expect(reply.headers).toMatchObject({
        'Content-Type': 'image/jpeg',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
      expect(reply.headers.ETag).toMatch(/^"[0-9a-f]{64}-thumb"$/);
    });

    it('answers 304 to a matching If-None-Match', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      const first = await file_(ean, a!, 'preview');
      const route = routes.find((r) => r.method === 'get' && r.path === '/api/products/:ean/images/:id/file/:variant')!;
      const again = await callImageRoute(route.handlers, {
        headers: { ...RITA, 'if-none-match': first.headers.ETag! },
        params: { ean, id: a!, variant: 'preview' },
      });
      expect(again.status).toBe(304);
    });

    it('serves the original only to people who may act on the review', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      expect((await file_(ean, a!, 'original', REQ)).status).toBe(403);
      expect((await file_(ean, a!, 'thumb', REQ)).status).toBe(200);
      expect((await file_(ean, a!, 'original', BIA)).status).toBe(200);
    });

    it("is 404 for another product's image id, an unknown id, a variant outside the list and a file that is gone", async () => {
      const ean = await product();
      const other = await product();
      const [a] = await gallery(ean);
      const [foreign] = await gallery(other, true, 10);
      expect((await file_(ean, foreign!, 'thumb')).status).toBe(404);
      expect((await file_(ean, imageId(55), 'thumb')).status).toBe(404);
      for (const variant of ['raw', '../thumb', 'THUMB', 'thumb.jpg', '']) {
        expect((await file_(ean, a!, variant)).status, variant).toBe(404);
      }
      volume.delete(`images/${ean}/${a}/thumb.jpg`);
      expect((await file_(ean, a!, 'thumb')).status).toBe(404);
      for (const id of ['../x', 'a/b', 'a'.repeat(33), 'G'.repeat(32)]) {
        expect([400, 404], id).toContain((await file_(ean, id, 'thumb')).status);
      }
    });

    it("does not serve another product's file when a row is poisoned with a valid job-layout path", async () => {
      const ean = await product();
      const other = await product();
      const [a] = await gallery(ean);
      const [foreign] = await gallery(other, true, 10);
      for (const [variant, column, file] of [
        ['thumb', 'thumb_path', 'thumb.jpg'],
        ['preview', 'preview_path', 'preview.jpg'],
        ['normalized', 'normalized_path', 'normalized.jpg'],
        ['original', 'original_path', 'original.jpg'],
      ] as const) {
        await pool.query(`UPDATE ${R}.product_image SET ${column} = $3 WHERE ean = $1 AND image_id = $2`, [
          ean,
          a,
          `images/${other}/${foreign}/${file}`,
        ]);
        expect((await file_(ean, a!, variant)).status, variant).toBe(404);
        // the right product with another image id is refused as well
        await pool.query(`UPDATE ${R}.product_image SET ${column} = $3 WHERE ean = $1 AND image_id = $2`, [
          ean,
          a,
          `images/${ean}/${imageId(2)}/${file}`,
        ]);
        expect((await file_(ean, a!, variant)).status, variant).toBe(404);
      }
    });

    it('reads the path from the database only: a poisoned row serves nothing', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      await pool.query(
        `UPDATE ${R}.product_image SET thumb_path = '../../etc/passwd' WHERE ean = $1 AND image_id = $2`,
        [ean, a]
      );
      volume.set('../../etc/passwd', Buffer.from('root:x'));
      expect((await file_(ean, a!, 'thumb')).status).toBe(404);
    });

    it('serves the original of the stored format', async () => {
      const ean = await product();
      const id = await image(ean, { n: 7, format: 'PNG' });
      await pool.query(`UPDATE ${R}.product_image SET original_path = $3 WHERE ean = $1 AND image_id = $2`, [
        ean,
        id,
        `images/${ean}/${id}/original.png`,
      ]);
      volume.set(`images/${ean}/${id}/original.png`, PNG);
      const reply = await file_(ean, id, 'original');
      expect(reply.headers['Content-Type']).toBe('image/png');
    });
  });

  describe('blockers (the provider registered for computeBlockers)', () => {
    const setMinimum = (minimum: number) =>
      pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', $1, 't', 't')`,
        [JSON.stringify({ images_min_images: minimum, images_required: minimum > 0 })]
      );

    it('with no rule set (images are not required by default), a product with zero images has no image blocker', async () => {
      const ean = await product();
      expect(await blockersOf(ean)).toEqual([]);
    });

    it('a category that turns the requirement off again has none either', async () => {
      const ean = await product();
      await setMinimum(0);
      expect(await blockersOf(ean)).toEqual([]);
    });

    it('a product that never had images, in a category that requires them, is blocked: below the minimum, nothing else', async () => {
      const ean = await product();
      await setMinimum(2);
      const run = await currentRun(pool, R, ean);
      const { blockers } = await computeBlockers(pool, { S: A, results: R }, ean, run, { approver: 'x@x.com' });
      expect(blockers.map((b) => b.code)).toEqual(['IMAGES_BELOW_MINIMUM']);
      expect(blockers[0]).toMatchObject({ params: { selected: 0, minimum: 2 } });
    });

    it('a product whose images were all rejected is below the minimum too', async () => {
      const ean = await product();
      await setMinimum(1);
      const ids = await gallery(ean);
      for (const id of ids) {
        expect((await reject(ean, id, { reasonCode: 'WRONG_PRODUCT' })).status).toBe(200);
      }
      expect(await blockersOf(ean)).toContain('IMAGES_BELOW_MINIMUM');
    });

    it('unconfirmed set -> IMAGES_NOT_CONFIRMED; confirmed on this run -> none', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      expect(await blockersOf(ean)).toEqual(['IMAGES_NOT_CONFIRMED']);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }], { confirm: true });
      expect(await blockersOf(ean)).toEqual([]);
    });

    it('a confirmation made on an earlier run does not count', async () => {
      const ean = await product();
      await gallery(ean);
      await pool.query(
        `INSERT INTO ${A}.image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id) VALUES ($1, 'run-0', 'x', NOW(), 1)`,
        [ean]
      );
      expect(await blockersOf(ean)).toContain('IMAGES_NOT_CONFIRMED');
    });

    it('fewer selected images than images.min_images -> IMAGES_BELOW_MINIMUM with the numbers', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      await putSet(
        ean,
        [
          { id: a!, selected: true, position: 1 },
          { id: b!, selected: false, position: null },
        ],
        { confirm: true }
      );
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', '{"images_required": true, "images_min_images": 3}', 't', 't')`
      );
      const run = await currentRun(pool, R, ean);
      const { blockers } = await computeBlockers(pool, { S: A, results: R }, ean, run, { approver: 'x@x.com' });
      expect(blockers.find((b) => b.code === 'IMAGES_BELOW_MINIMUM')).toMatchObject({
        target: { kind: 'images', key: 'set' },
        params: { selected: 1, minimum: 3 },
      });
    });

    it('images that are not required impose no minimum', async () => {
      const ean = await product();
      await image(ean, { n: 1 });
      await pool.query(`INSERT INTO ${R}.product_image_set (ean, run_id, selected_count) VALUES ($1, 'run-1', 0)`, [
        ean,
      ]);
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', '{"images_required": false}', 't', 't')`
      );
      await pool.query(
        `INSERT INTO ${A}.image_set_confirmation (product_ean, run_id, confirmed_by, confirmed_at, event_id) VALUES ($1, 'run-1', 'x', NOW(), 1)`,
        [ean]
      );
      expect(await blockersOf(ean)).toEqual([]);
    });

    it('rights: required by the images_require_rights_cleared rule (not by the old environment flag)', async () => {
      const ean = await product();
      const [a, b] = await gallery(ean);
      await putSet(
        ean,
        [
          { id: a!, selected: true, position: 1 },
          { id: b!, selected: false, position: null },
        ],
        { confirm: true }
      );
      process.env.IMAGES_REQUIRE_RIGHTS_CLEARED = 'true';
      expect(await blockersOf(ean)).toEqual([]);
      delete process.env.IMAGES_REQUIRE_RIGHTS_CLEARED;
      await pool.query(
        `INSERT INTO ${A}.category_settings (scope, scope_id, overrides, updated_by, updated_by_id)
         VALUES ('category', 'cat-1', '{"images_require_rights_cleared": true}', 't', 't')`
      );
      expect(await blockersOf(ean)).toEqual(['RIGHTS_NOT_CLEARED']);
      await rights(ean, a!, { state: 'CLEARED' });
      expect(await blockersOf(ean)).toEqual([]);
    });

    it('the review bundle of the workstation lists the blocker of an unconfirmed set, and drops it once confirmed', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      const bundle = async () =>
        (await call('get', '/api/products/:ean/review', { ean })).body?.blockers?.map((b) => [
          b.code,
          b.target,
          b.messageCode,
        ]);
      expect(await bundle()).toEqual([
        ['IMAGES_NOT_CONFIRMED', { kind: 'images', key: 'set' }, 'blockers.IMAGES_NOT_CONFIRMED'],
      ]);
      await putSet(ean, [{ id: a!, selected: true, position: 1 }], { confirm: true });
      expect(await bundle()).toEqual([]);
    });

    it('the approval of the review route is blocked until the set is confirmed, then goes through', async () => {
      const ean = await product();
      const [a] = await gallery(ean);
      const review = routes.find((r) => r.method === 'put' && r.path === '/api/products/:ean/review')!;
      const approve = async () =>
        (await callImageRoute(review.handlers, {
          headers: RITA,
          params: { ean },
          body: { status: 'APPROVED', runId: 'run-1', basedOnEventId: await lastEvent(ean) },
        })) as Reply;
      const blocked = await approve();
      expect(blocked.status).toBe(409);
      expect(blocked.body?.code).toBe('BLOCKED');
      expect(blocked.body?.blockers?.map((b) => b.code)).toContain('IMAGES_NOT_CONFIRMED');
      await putSet(ean, [{ id: a!, selected: true, position: 1 }], { confirm: true });
      expect((await approve()).status).toBe(200);
    });
  });
});
