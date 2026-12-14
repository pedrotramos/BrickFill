/* eslint-disable @typescript-eslint/no-explicit-any -- JSON bodies are checked field by field */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { capabilitiesFor, installAuthz, type Authz } from '../authz';
import { recordingAppkit, runChain, type RecordedRoute } from '../authz/test-harness';
import { runMigrations } from '../db/migrate';
import { WORKFLOW_STATES, type WorkflowState } from '../workflow';
import { setupCatalogListRoutes } from './catalog-list-routes';

/**
 * The catalog list SQL on a real Postgres (BRICKFILL_TEST_PG=1 with BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/
 * _PASSWORD; a throwaway database), driven through the real routes. The facts are the BE-3 matrix
 * (tests/fixtures/workflow_matrix.json), so the counts here must equal what the fragment derives there.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const connection = {
  host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
  port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
  database: process.env.BRICKFILL_TEST_PG_DATABASE,
  user: process.env.BRICKFILL_TEST_PG_USER,
  password: process.env.BRICKFILL_TEST_PG_PASSWORD,
};

const queriesDirectory = join(__dirname, '..', '..', 'config', 'lakebase-queries');
const migrationsDirectory = join(__dirname, '..', 'migrations');
const T0 = Date.UTC(2026, 2, 1);
const at = (hours: number) => new Date(T0 + hours * 3_600_000);
const utcWallClock = (hours: number) => at(hours).toISOString().slice(0, -1);
const HEADERS = { 'x-forwarded-email': 'rita@example.com', 'x-forwarded-user': '7' };

interface Fact {
  name: string;
  title?: string;
  brand?: string;
  category?: string;
  enrichment?: { run: string; at: number };
  open?: string;
  items?: [string, number, string | null][];
  review?: { status: string; run: string | null; at: number; ever: number | null };
  publication?: { run: string; d: number; at: number };
  events?: [string, number][];
  expect: { state: WorkflowState };
}
const matrix = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', '..', 'tests', 'fixtures', 'workflow_matrix.json'), 'utf8')
) as Fact[];

/** Products the matrix does not have: awkward titles, accents, a long GTIN to type with dashes. */
const extras: Fact[] = [
  {
    name: 'pct',
    title: 'A%B Speaker',
    category: 'Audio',
    enrichment: { run: 'r1', at: 10 },
    expect: { state: 'AWAITING_REVIEW' },
  },
  {
    name: 'underscore',
    title: 'A_B Speaker',
    category: 'Audio',
    enrichment: { run: 'r1', at: 10 },
    expect: { state: 'AWAITING_REVIEW' },
  },
  {
    name: 'plain',
    title: 'AxB Speaker',
    category: 'Audio',
    enrichment: { run: 'r1', at: 10 },
    expect: { state: 'AWAITING_REVIEW' },
  },
  { name: 'backslash', title: 'Back\\slash Mug', category: 'Kitchen', expect: { state: 'NOT_ENRICHED' } },
  { name: 'accent', title: 'Café Grinder', category: 'Kitchen', brand: 'Moka', expect: { state: 'NOT_ENRICHED' } },
  { name: 'quote', title: "Fish'n'Chips Tray", category: "Chef's", expect: { state: 'NOT_ENRICHED' } },
];

const stripComments = (text: string) => text.replace(/^--.*\n/gm, '').trim();
const standIn = (name: string) => stripComments(readFileSync(join(queriesDirectory, name), 'utf8'));

describe.skipIf(!enabled)('catalog list API on Postgres', () => {
  const tag = `bfc_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const sql = { app: schemas.app.sql, results: schemas.results.sql, serving: schemas.serving.sql };
  const env = {
    LAKEBASE_APP_SCHEMA: schemas.app.name,
    LAKEBASE_RESULTS_SCHEMA: schemas.results.name,
    LAKEBASE_SYNC_SCHEMA: schemas.serving.name,
    ENRICHMENT_MAX_PRODUCTS: '25',
  };
  let pool: pg.Pool;
  let routes: RecordedRoute[];
  const eanOf = new Map<string, string>(); // fact name -> ean
  let requestId = 0;
  const all: Fact[] = [];
  const route = (method: string, path: string) => routes.find((r) => r.method === method && r.path === path)!;

  const get = async (query: Record<string, string> = {}) => {
    const reply = await runChain(route('get', '/api/catalog/products').handlers, { headers: HEADERS, query });
    return { status: reply.status, body: reply.body as Record<string, any> };
  };
  const post = async (body: unknown) => {
    const reply = await runChain(route('post', '/api/catalog/select-all').handlers, { headers: HEADERS, body });
    return { status: reply.status, body: reply.body as Record<string, any> };
  };
  const overview = async () => {
    const reply = await runChain(route('get', '/api/catalog/overview').handlers, { headers: HEADERS });
    return { status: reply.status, body: reply.body as Record<string, any> };
  };

  /** Every page of a query, following nextCursor; fails on a loop or on more pages than rows. */
  async function walk(query: Record<string, string>) {
    const pages: Record<string, any>[][] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 200; guard += 1) {
      const { status, body } = await get({ ...query, ...(cursor ? { cursor } : {}) });
      expect(status, JSON.stringify(body)).toBe(200);
      pages.push(body.rows);
      if (!body.nextCursor) return pages;
      cursor = body.nextCursor;
    }
    throw new Error('the cursor never ended');
  }

  async function insertFact(row: Fact, index: number) {
    const ean = `789${String(index).padStart(10, '0')}`;
    eanOf.set(row.name, ean);
    await pool.query(
      `INSERT INTO ${sql.serving}.products (gtin, product_id, title, brand, category, category_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $5, TRUE)`,
      [ean, `p-${ean}`, row.title ?? `Product ${ean}`, row.brand ?? 'Acme', row.category ?? `Cat ${index % 3}`]
    );
    if (row.enrichment) {
      await pool.query(
        `INSERT INTO ${sql.results}.product_enrichment
           (ean, run_id, created_at, status, result_json, quality_score, required_count, filled_required_count, required_coverage)
         VALUES ($1, $2, $3, 'ENRICHED', '{}', $4, 10, $5, $6)`,
        [ean, row.enrichment.run, utcWallClock(row.enrichment.at), (index % 10) / 10, index % 11, (index % 11) / 10]
      );
    }
    if (row.open) {
      await pool.query(
        `INSERT INTO ${sql.app}.work_item (request_id, ean, state, created_at) VALUES ($1, $2, $3, $4)`,
        [requestId, ean, row.open, at(25)]
      );
    }
    for (const [state, hour, error] of row.items ?? []) {
      await pool.query(
        `INSERT INTO ${sql.app}.work_item (request_id, ean, state, error_code, created_at, finished_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [requestId, ean, state, error, at(hour)]
      );
    }
    if (row.review) {
      await pool.query(
        `INSERT INTO ${sql.app}.product_review (product_ean, status, run_id, updated_by, updated_at)
         VALUES ($1, $2, $3, 'matrix', $4)`,
        [ean, row.review.status, row.review.run, at(row.review.at)]
      );
      await pool.query(`UPDATE ${sql.app}.product_review SET ever_approved_at = $2 WHERE product_ean = $1`, [
        ean,
        row.review.ever === null ? null : at(row.review.ever),
      ]);
    }
    if (row.publication) {
      await pool.query(
        `INSERT INTO ${sql.results}.publication (ean, run_id, decision_updated_at, published_at) VALUES ($1, $2, $3, $4)`,
        [ean, row.publication.run, at(row.publication.d), at(row.publication.at)]
      );
    }
    for (const [event, hour] of row.events ?? []) {
      await pool.query(
        `INSERT INTO ${sql.app}.audit_event (product_ean, event_type, actor, created_at) VALUES ($1, $2, 'matrix', $3)`,
        [ean, event, at(hour)]
      );
    }
  }

  const expectedCount = (state: WorkflowState, among: Fact[] = all) =>
    among.filter((fact) => fact.expect.state === state).length;

  beforeAll(async () => {
    pool = new pg.Pool({ ...connection, max: 4 });
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${sql.serving}`);
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${sql.results}`);
    await pool.query(`CREATE TABLE ${sql.serving}.products (
      gtin TEXT, product_id TEXT, title TEXT, brand TEXT, department_id TEXT, department TEXT,
      category_id TEXT, category TEXT, subcategory_id TEXT, subcategory TEXT, is_active BOOLEAN)`);
    await pool.query(`CREATE TABLE ${sql.results}.product_enrichment AS ${standIn('_pending_product_enrichment.sql')}`);
    await pool.query(`CREATE TABLE ${sql.results}.validation_issue AS ${standIn('_pending_validation_issue.sql')}`);
    await runMigrations(pool, { directory: migrationsDirectory, schemas });
    // work_item is the real table of migration 030_runs (BE-6). The matrix states facts its one-open-item index forbids,
    // so the index is dropped for this throwaway schema (as workflow.pg.test.ts does); every item needs a request.
    await pool.query(`DROP INDEX ${sql.app}.work_item_one_open_per_ean`);
    requestId = Number(
      (
        await pool.query(
          `INSERT INTO ${sql.app}.enrichment_request (run_id, product_eans, requested_by, requested_by_id)
           VALUES (NULL, '{}', 'matrix', 'matrix') RETURNING id`
        )
      ).rows[0].id
    );
    await pool.query(`CREATE TABLE ${sql.results}.publication AS ${standIn('_pending_publication.sql')}`);
    all.push(...matrix, ...extras);
    for (const [index, fact] of all.entries()) await insertFact(fact, index);

    const authz = {
      access: async (email: string) => ({
        email,
        roles: ['REVIEWER'],
        capabilities: capabilitiesFor(['REVIEWER']),
        member: true,
        active: true,
      }),
    } as unknown as Authz;
    installAuthz(authz);
    const recorded = recordingAppkit({ query: (text: string, params?: unknown[]) => pool.query(text, params) });
    setupCatalogListRoutes(recorded.appkit as never, { env, probeRetryMs: 0 });
    routes = recorded.routes;
  });
  afterAll(async () => {
    installAuthz(undefined);
    for (const schema of Object.values(sql)) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });
  afterEach(() => undefined);

  describe('counts equal the BE-3 matrix', () => {
    it('has the matrix and every state in it', () => {
      expect(matrix.length).toBeGreaterThanOrEqual(40);
      expect(new Set(matrix.map((row) => row.expect.state)).size).toBe(8);
    });

    it('counts every workflow state exactly as the facts derive it, and the tabs add up', async () => {
      const { status, body } = await get();
      expect(status).toBe(200);
      for (const state of WORKFLOW_STATES) expect(body.facets.states[state], state).toBe(expectedCount(state));
      const total = all.length;
      expect(body.facets.tabs.all).toBe(total);
      expect(body.facets.tabs.review).toBe(
        expectedCount('AWAITING_REVIEW') + expectedCount('IN_REVIEW') + expectedCount('REOPENED')
      );
      expect(body.facets.subs).toEqual({
        awaiting: expectedCount('AWAITING_REVIEW'),
        in_review: expectedCount('IN_REVIEW'),
        reopened: expectedCount('REOPENED'),
      });
      expect(Object.values(body.facets.states as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(total);
    });

    it('lists, in the rows, the state the matrix expects for each product', async () => {
      const pages = await walk({ limit: '100' });
      const rows = pages.flat();
      expect(rows).toHaveLength(all.length);
      const byEan = new Map(rows.map((row) => [row.ean, row]));
      const mismatches = all
        .filter((fact) => byEan.get(eanOf.get(fact.name)!)?.workflow.state !== fact.expect.state)
        .map((fact) => `${fact.name}: ${String(byEan.get(eanOf.get(fact.name)!)?.workflow.state)}`);
      expect(mismatches).toEqual([]);
    });

    it('filters by tab and sub-chip to exactly those states, and totals the filter', async () => {
      for (const [tab, states] of [
        ['not_enriched', ['NOT_ENRICHED']],
        ['enriching', ['ENRICHING']],
        ['approved', ['APPROVED']],
        ['published', ['PUBLISHED']],
        ['rejected', ['REJECTED']],
        ['review', ['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']],
      ] as const) {
        const rows = (await walk({ tab, limit: '100' })).flat();
        expect(new Set(rows.map((row) => row.workflow.state)).size, tab).toBeLessThanOrEqual(states.length);
        for (const row of rows) expect(states as readonly string[], tab).toContain(row.workflow.state);
        const { body } = await get({ tab, limit: '1' });
        expect(body.total, tab).toBe(rows.length);
        expect(rows.length, tab).toBe(states.reduce((n, s) => n + expectedCount(s as WorkflowState), 0));
      }
      const reopened = (await walk({ tab: 'review', sub: 'reopened' })).flat();
      expect(reopened).toHaveLength(expectedCount('REOPENED'));
    });

    it('answers the same totals in the overview', async () => {
      const { status, body } = await overview();
      expect(status).toBe(200);
      expect(body.total).toBe(all.length);
      for (const state of WORKFLOW_STATES) expect(body.states[state], state).toBe(expectedCount(state));
      expect(body.queue.total).toBe(
        expectedCount('AWAITING_REVIEW') + expectedCount('IN_REVIEW') + expectedCount('REOPENED')
      );
      expect(body.queue.nextEan).toBe(body.reviewFirst[0].ean);
      expect(body.reviewFirst.length).toBeLessThanOrEqual(5);
      for (const row of body.reviewFirst) {
        expect(['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']).toContain(row.workflow.state);
      }
      expect(body.signals).toEqual({ available: false });
      expect(body.coverage.length).toBeGreaterThan(0);
      expect(body.updatedAt).not.toBeNull();
    });

    it('overview: the oldest wait first without signals', async () => {
      const { body } = await overview();
      const since = body.reviewFirst.map((row: any) => new Date(row.workflow.since).getTime());
      expect(since).toEqual([...since].sort((a, b) => a - b));
    });
  });

  describe('paging', () => {
    const orderings: Record<string, (a: any, b: any) => number> = {
      title: () => 0, // checked against the database's own collation below
      coverage: (a, b) => (a.requiredCoverage ?? 1e9) - (b.requiredCoverage ?? 1e9),
      quality_asc: (a, b) => (a.qualityScore ?? 1e9) - (b.qualityScore ?? 1e9),
      quality_desc: (a, b) => (b.qualityScore ?? -1e9) - (a.qualityScore ?? -1e9),
      updated: (a, b) =>
        (b.workflow.since ? Date.parse(b.workflow.since) : -1e18) -
        (a.workflow.since ? Date.parse(a.workflow.since) : -1e18),
    };

    it.each(Object.keys(orderings))(
      'walks the whole catalog with sort=%s in pages of 7, once each and in order',
      async (sort) => {
        const pages = await walk({ sort, limit: '7' });
        const rows = pages.flat();
        const eans = rows.map((row) => row.ean);
        expect(new Set(eans).size).toBe(eans.length);
        expect(eans.length).toBe(all.length);
        for (const page of pages.slice(0, -1)) expect(page).toHaveLength(7);
        if (sort === 'title') {
          const oracle = await pool.query(`SELECT gtin FROM ${sql.serving}.products ORDER BY TRIM(title), gtin`);
          expect(eans).toEqual(oracle.rows.map((row) => row.gtin));
        }
        // never out of order: each row sorts at or after the one before it
        for (let i = 1; i < rows.length; i += 1) {
          if (sort === 'title') continue;
          if (sort === 'updated' && rows[i - 1].workflow.since === null) expect(rows[i].workflow.since).toBeNull();
          else if (sort !== 'updated' || rows[i].workflow.since !== null) {
            expect(orderings[sort]!(rows[i - 1], rows[i]), `${sort} @${i}`).toBeLessThanOrEqual(0);
          }
        }
      }
    );

    it('gives the same order whatever the page size', async () => {
      const small = (await walk({ limit: '3' })).flat().map((row) => row.ean);
      const large = (await walk({ limit: '100' })).flat().map((row) => row.ean);
      expect(small).toEqual(large);
    });

    it('ends exactly on the last row: no empty extra page when the count is a multiple of the page size', async () => {
      const pages = await walk({ limit: String(all.length) });
      expect(pages).toHaveLength(1);
    });

    it('keeps paging stable inside a filter', async () => {
      const pages = await walk({ tab: 'review', limit: '2' });
      const eans = pages.flat().map((row) => row.ean);
      expect(new Set(eans).size).toBe(eans.length);
      expect(eans.length).toBe(
        expectedCount('AWAITING_REVIEW') + expectedCount('IN_REVIEW') + expectedCount('REOPENED')
      );
    });

    it('refuses a cursor made for another sort with 400 INVALID_PAGING, not a 500', async () => {
      const first = await get({ limit: '2' });
      const reply = await get({ limit: '2', sort: 'updated', cursor: first.body.nextCursor });
      expect(reply.status).toBe(400);
      expect(reply.body.code).toBe('INVALID_PAGING');
    });
  });

  describe('search', () => {
    const titles = async (q: string, extra: Record<string, string> = {}) =>
      (await walk({ q, ...extra })).flat().map((row) => row.title as string);

    it('treats % and _ as plain characters, never as wildcards', async () => {
      expect(await titles('A%B')).toEqual(['A%B Speaker']);
      expect(await titles('A_B')).toEqual(['A_B Speaker']);
      expect(await titles('%')).toEqual(['A%B Speaker']);
      expect(await titles('_')).toEqual(expect.arrayContaining(['A_B Speaker']));
      expect((await titles('_')).every((title) => title.includes('_'))).toBe(true);
    });

    it('treats a backslash as a plain character and does not fail on an odd number of them', async () => {
      expect(await titles('back\\slash')).toEqual(['Back\\slash Mug']);
      expect(await titles('\\')).toEqual(['Back\\slash Mug']);
      expect(await titles('\\\\\\')).toEqual([]);
    });

    it('never lets a quote or SQL text change the query', async () => {
      expect(await titles("fish'n'chips")).toEqual(["Fish'n'Chips Tray"]);
      expect(await titles("'; DROP TABLE x; --")).toEqual([]);
      const { status } = await get();
      expect(status).toBe(200);
    });

    it('finds by case and accent: cafe, CAFÉ and café are the same search', async () => {
      for (const q of ['cafe', 'CAFÉ', 'café', 'Cafe Grinder', 'moka'])
        expect(await titles(q), q).toEqual(['Café Grinder']);
    });

    it('needs every word, in any order', async () => {
      expect(await titles('speaker audio')).toHaveLength(3);
      expect(await titles('speaker grinder')).toEqual([]);
      expect(await titles('grinder   café')).toEqual(['Café Grinder']);
    });

    it('finds a GTIN typed with spaces, dashes or dots, or only part of it', async () => {
      const ean = eanOf.get('accent')!;
      const grouped = `${ean.slice(0, 4)} ${ean.slice(4, 8)}-${ean.slice(8)}`;
      for (const q of [grouped, ean, ean.slice(0, 4) + '.' + ean.slice(4)]) {
        const rows = (await walk({ q })).flat();
        expect(
          rows.map((row) => row.ean),
          q
        ).toContain(ean);
      }
    });

    it('filters by category, exactly', async () => {
      expect(await titles('', { category: 'Kitchen' })).toHaveLength(2);
      expect(await titles('', { category: "Chef's" })).toEqual(["Fish'n'Chips Tray"]);
      expect(await titles('', { category: 'kitchen' })).toEqual([]);
      expect(await titles('', { category: 'Audio', q: 'a%b' })).toEqual(['A%B Speaker']);
    });

    it('facets follow the search and category but not the tab, so the tab counts stay honest', async () => {
      const { body } = await get({ category: 'Audio', tab: 'rejected' });
      expect(body.facets.tabs.all).toBe(3);
      expect(body.facets.states.AWAITING_REVIEW).toBe(3);
      expect(body.total).toBe(0);
      expect(body.rows).toEqual([]);
    });

    it('answers an empty result with empty rows, no cursor and zero totals', async () => {
      const { status, body } = await get({ q: 'zzzz-no-such-product' });
      expect(status).toBe(200);
      expect(body).toMatchObject({ rows: [], nextCursor: null, total: 0 });
      expect(body.facets.tabs.all).toBe(0);
    });

    it('refuses hostile input with 400, never 500', async () => {
      for (const query of [
        { q: 'a\u0000b' } as Record<string, string>,
        { category: '\u0000' },
        { cursor: 'x'.repeat(4000) },
        { limit: '1;DROP' },
      ]) {
        const reply = await get(query);
        expect(reply.status, JSON.stringify(query).slice(0, 40)).toBe(400);
      }
    });
  });

  describe('impact', () => {
    it('refuses sort=impact while there is no signal table, with 400 SIGNALS_UNAVAILABLE', async () => {
      const reply = await get({ sort: 'impact' });
      expect(reply.status).toBe(400);
      expect(reply.body.code).toBe('SIGNALS_UNAVAILABLE');
      expect((await get()).body.signals).toEqual({ available: false });
    });

    it('refuses it too when the table exists but holds no signal', async () => {
      await pool.query(
        `CREATE TABLE ${sql.results}.product_signal (product_id TEXT, ean TEXT, impact_pct SMALLINT, metric TEXT, signal_date DATE)`
      );
      const reply = await get({ sort: 'impact' });
      expect(reply.status).toBe(400);
      expect(reply.body.code).toBe('SIGNALS_UNAVAILABLE');
    });

    it('orders by impact (highest first, none last), then the larger coverage gap, then title; and pages through all of it', async () => {
      const withSignal = ['plain', 'pct', 'accent', 'quote'];
      const scores = [40, 90, 90, 10];
      for (const [i, name] of withSignal.entries()) {
        const ean = eanOf.get(name)!;
        await pool.query(`INSERT INTO ${sql.results}.product_signal VALUES ($1, $2, $3, 'margin', '2026-11-30')`, [
          `p-${ean}`,
          ean,
          scores[i],
        ]);
      }
      const rows = (await walk({ sort: 'impact', limit: '4' })).flat();
      expect(rows).toHaveLength(all.length);
      const ranked = rows.slice(0, 4);
      expect(ranked.map((row) => row.impact?.score)).toEqual([90, 90, 40, 10]);
      // both 90s: 'pct' is enriched (coverage known) and 'accent' is not: the one without coverage sorts after
      expect(ranked[0]!.impact).toEqual({ score: 90, metric: 'margin', signalDate: '2026-11-30' });
      for (const row of rows.slice(4)) expect(row).not.toHaveProperty('impact');
      expect(new Set(rows.map((row) => row.ean)).size).toBe(rows.length);
      expect((await get()).body.signals).toEqual({ available: true });
    });

    it('puts the impact first in the overview queue once signals exist', async () => {
      const { body } = await overview();
      expect(body.signals).toEqual({ available: true });
      const scores = body.reviewFirst.map((row: any) => row.impact?.score ?? -1);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    });
  });

  describe('images', () => {
    it('counts none, with no thumbnail, until the image tables exist', async () => {
      const rows = (await walk({ q: 'speaker' })).flat();
      for (const row of rows) expect(row.images).toEqual({ count: 0, issueCount: 0, primaryThumbUrl: null });
    });

    it('counts the proposed set of the current run, flags what needs a look, and points at the cover thumbnail', async () => {
      await pool.query(`CREATE TABLE ${sql.results}.product_image (
        ean TEXT, image_id TEXT, origin TEXT, last_seen_run_id TEXT, status TEXT, verdict TEXT,
        proposed_selected BOOLEAN, proposed_position INT, PRIMARY KEY (ean, image_id))`);
      const ean = eanOf.get('plain')!;
      const insert = (
        id: string,
        run: string,
        origin: string,
        verdict: string,
        selected: boolean,
        position: number | null
      ) =>
        pool.query(`INSERT INTO ${sql.results}.product_image VALUES ($1, $2, $3, $4, 'NORMALIZED', $5, $6, $7)`, [
          ean,
          id,
          origin,
          run,
          verdict,
          selected,
          position,
        ]);
      await insert('cover', 'r1', 'SCRAPED', 'GOOD', true, 1);
      await insert('back', 'r1', 'SCRAPED', 'GOOD', true, 2);
      await insert('outlier', 'r1', 'SCRAPED', 'CHECK', false, null);
      await insert('old-run', 'r0', 'SCRAPED', 'POOR', true, 1); // another run: not current
      await insert('mine', 'r0', 'UPLOADED', 'GOOD', true, 3); // an upload persists across runs
      const row = (await walk({ q: 'axb' })).flat()[0]!;
      expect(row.images).toEqual({
        count: 3,
        issueCount: 1,
        primaryThumbUrl: `/api/products/${ean}/images/cover/file/thumb`,
      });
      const other = (await walk({ q: 'a%b' })).flat()[0]!;
      expect(other.images.count).toBe(0);
    });
  });

  describe('select-all', () => {
    it('answers the GTINs of a filter, without the ones being enriched, and says how many matched', async () => {
      const { status, body } = await post({ tab: 'all' });
      expect(status).toBe(200);
      expect(body.matching).toBe(all.length);
      expect(body.openCount).toBe(expectedCount('ENRICHING'));
      expect(body.cap).toBe(25);
      expect(body.eans).toHaveLength(25);
      expect(body.capped).toBe(true);
      expect(new Set(body.eans).size).toBe(25);
    });

    it('is not capped when the filter fits, and lists every selectable product of it', async () => {
      const { body } = await post({ category: 'Kitchen' });
      expect(body).toMatchObject({ matching: 2, openCount: 0, capped: false });
      expect([...body.eans].sort()).toEqual([eanOf.get('backslash')!, eanOf.get('accent')!].sort());
    });

    it('applies the search and tab like the list does', async () => {
      const { body } = await post({ tab: 'review', q: 'speaker' });
      expect(body.eans).toHaveLength(3);
      const none = await post({ q: 'zzzz-none' });
      expect(none.body).toMatchObject({ eans: [], matching: 0, openCount: 0, capped: false });
    });

    it('counts a filter of only running products as matching with nothing to select', async () => {
      const { body } = await post({ tab: 'enriching' });
      expect(body.eans).toEqual([]);
      expect(body.matching).toBe(expectedCount('ENRICHING'));
      expect(body.openCount).toBe(expectedCount('ENRICHING'));
    });

    it('escapes the search the same way', async () => {
      expect((await post({ q: 'A%B' })).body.matching).toBe(1);
      expect((await post({ q: '\\' })).status).toBe(200);
    });
  });
});
