/* eslint-disable @typescript-eslint/no-explicit-any -- JSON bodies are checked field by field */
import { afterEach, describe, expect, it } from 'vitest';
import { capabilitiesFor, installAuthz, type Authz, type Role } from '../authz';
import { recordingAppkit, runChain, type RecordedRoute } from '../authz/test-harness';
import { join } from 'node:path';
import {
  loadCatalogQueries,
  decodeCatalogCursor,
  encodeCatalogCursor,
  parseCatalogQuery,
  setupCatalogListRoutes,
} from './catalog-list-routes';

/**
 * The catalog list API (design BE-5) against a fake database: what the routes accept, what they refuse before any
 * query runs, and how the rows become the DTO of ui-spec 8. The SQL itself runs in catalog-list.pg.test.ts.
 */

const HEADERS = { 'x-forwarded-email': 'rita@example.com', 'x-forwarded-user': '7' };

function fakeAuthz(roles: Role[], active = true): Authz {
  return {
    access: async (email: string) => ({
      email,
      roles,
      capabilities: active ? capabilitiesFor(roles) : [],
      member: true,
      active,
    }),
  } as unknown as Authz;
}

interface Call {
  text: string;
  params: unknown[];
}

const FACETS = {
  not_enriched: 3,
  enriching: 1,
  awaiting_review: 4,
  in_review: 2,
  approved: 1,
  published: 5,
  reopened: 2,
  rejected: 1,
  signals_available: true,
};

const listRow = (n: number, extra: Record<string, unknown> = {}) => ({
  ean: `789000000000${n}`,
  product_id: `p-${n}`,
  display_title: `Product ${n}`,
  brand: 'JBL',
  category: 'Headphones',
  subcategory: 'Wireless',
  workflow_state: 'AWAITING_REVIEW',
  state_since: new Date('2026-12-01T10:00:00Z'),
  reason_code: null,
  reason_params: {},
  published_run_id: null,
  previously_enriched: true,
  exception_code: null,
  images_to_check: false,
  stale_source: false,
  blockers: [],
  required_count: 9,
  filled_required_count: 7,
  required_coverage: 77.8,
  quality_score: 0.91,
  image_count: 0,
  image_issue_count: 0,
  primary_image_id: null,
  impact_pct: null,
  impact_metric: null,
  signal_date: null,
  updated_at: new Date('2026-12-01T09:00:00Z'),
  k1: 0,
  k2: 0,
  k3: `Product ${n}`,
  k4: `789000000000${n}`,
  ...extra,
});

interface Fake {
  calls: Call[];
  rows: Record<string, unknown>[];
  facets: Record<string, unknown>;
  selectAll: Record<string, unknown>;
  overview: Record<string, unknown>;
  fail: boolean;
  tables: { signal: boolean; image: boolean };
}

function mount(options: { roles?: Role[]; env?: NodeJS.ProcessEnv } = {}) {
  const fake: Fake = {
    calls: [],
    rows: [],
    facets: FACETS,
    selectAll: { eans: [], matching: 0, open_count: 0 },
    overview: {},
    fail: false,
    tables: { signal: true, image: true },
  };
  const lakebase = {
    async query(text: string, params: unknown[] = []) {
      if (text.includes('to_regclass')) {
        const name = String(params[0]);
        const exists = name.endsWith('product_signal')
          ? fake.tables.signal
          : name.endsWith('product_image')
            ? fake.tables.image
            : true;
        return { rows: [{ exists }] };
      }
      fake.calls.push({ text, params });
      if (fake.fail) throw new Error('connection to "lakebase.internal:5432" refused');
      if (text.includes('AS eans')) return { rows: [fake.selectAll] };
      if (text.includes('AS exceptions')) return { rows: [fake.overview] };
      if (text.includes('AS signals_available') && text.includes('AS awaiting_review,')) {
        return { rows: [fake.facets] };
      }
      if (text.includes('AS k1')) return { rows: fake.rows };
      throw new Error(`unexpected query: ${text.slice(0, 80)}`);
    },
  };
  const { appkit, routes } = recordingAppkit(lakebase);
  installAuthz(fakeAuthz(options.roles ?? ['REVIEWER']));
  setupCatalogListRoutes(appkit as never, { env: options.env ?? {}, probeRetryMs: 0 });
  const route = (method: string, path: string): RecordedRoute => {
    const found = routes.find((r) => r.method === method && r.path === path);
    if (!found) throw new Error(`no route ${method} ${path}`);
    return found;
  };
  const get = (query: Record<string, unknown> = {}, headers: Record<string, string> = HEADERS) =>
    runChain(route('get', '/api/catalog/products').handlers, { headers, query });
  const overview = (headers: Record<string, string> = HEADERS) =>
    runChain(route('get', '/api/catalog/overview').handlers, { headers });
  const selectAll = (body: unknown, headers: Record<string, string> = HEADERS) =>
    runChain(route('post', '/api/catalog/select-all').handlers, { headers, body });
  const dataCalls = () => fake.calls;
  return { fake, routes, get, overview, selectAll, dataCalls };
}

afterEach(() => installAuthz(undefined));

describe('parseCatalogQuery', () => {
  const ok = (input: Record<string, unknown>) => {
    const parsed = parseCatalogQuery(input);
    if (!parsed.ok) throw new Error(`expected ok, got ${parsed.code}: ${parsed.error}`);
    return parsed.query;
  };
  const refused = (input: Record<string, unknown>) => {
    const parsed = parseCatalogQuery(input);
    if (parsed.ok) throw new Error(`expected a refusal for ${JSON.stringify(input)}`);
    return parsed;
  };

  it('has defaults: every product, by title, 50 a page, list view, no filters', () => {
    expect(ok({})).toMatchObject({
      tab: 'all',
      sub: null,
      q: '',
      category: '',
      sort: 'title',
      limit: 50,
      view: 'list',
      cursor: null,
      states: [],
    });
  });

  it('maps tabs and sub-chips to workflow states; Needs review is the three states a person owes a decision on', () => {
    expect(ok({ tab: 'not_enriched' }).states).toEqual(['NOT_ENRICHED']);
    expect(ok({ tab: 'enriching' }).states).toEqual(['ENRICHING']);
    expect(ok({ tab: 'approved' }).states).toEqual(['APPROVED']);
    expect(ok({ tab: 'published' }).states).toEqual(['PUBLISHED']);
    expect(ok({ tab: 'rejected' }).states).toEqual(['REJECTED']);
    expect(ok({ tab: 'review' }).states).toEqual(['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']);
    expect(ok({ tab: 'review', sub: 'reopened' }).states).toEqual(['REOPENED']);
    expect(ok({ tab: 'review', sub: 'awaiting' }).states).toEqual(['AWAITING_REVIEW']);
    expect(ok({ tab: 'review', sub: 'in_review' }).states).toEqual(['IN_REVIEW']);
  });

  it('refuses an unknown tab, sub, sort or view, and a sub outside the review tab', () => {
    for (const input of [
      { tab: 'everything' },
      { tab: 'review', sub: 'nope' },
      { tab: 'approved', sub: 'reopened' },
      { sub: 'awaiting' },
      { sort: 'price' },
      { view: 'grid' },
    ]) {
      expect(refused(input)).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
    }
  });

  it('refuses a query parameter sent twice or as an object instead of reading the first or crashing', () => {
    for (const input of [
      { q: ['a', 'b'] },
      { tab: ['all', 'review'] },
      { limit: ['1', '2'] },
      { category: { a: 1 } },
    ]) {
      const parsed = refused(input);
      expect(['INVALID_CATALOG_QUERY', 'INVALID_PAGING']).toContain(parsed.code);
    }
  });

  it('refuses a bad page size with INVALID_PAGING: not a number, fractional, zero, negative, huge, in exponent form', () => {
    for (const limit of ['abc', '1.5', '0', '-1', '101', '1e2', '', ' ', '0x10', '9999999999999999999', 'NaN']) {
      expect(refused({ limit }), `limit=${limit}`).toMatchObject({ code: 'INVALID_PAGING' });
    }
    expect(ok({ limit: '1' }).limit).toBe(1);
    expect(ok({ limit: '100' }).limit).toBe(100);
  });

  it('refuses a cursor that is not ours: garbage, wrong shape, another sort, oversize, non-finite numbers', () => {
    const good = encodeCatalogCursor('title', [0, 0, 'Product 1', '7890000000001']);
    expect(ok({ cursor: good }).cursor).toEqual({ keys: [0, 0, 'Product 1', '7890000000001'] });
    const oddlyShaped = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const cursor of [
      'not-a-cursor',
      '%%%',
      oddlyShaped({}),
      oddlyShaped({ s: 'title', k: [1, 2, 3] }),
      oddlyShaped({ s: 'title', k: ['a', 0, 'b', 'c'] }),
      oddlyShaped({ s: 'title', k: [0, 0, 5, 'c'] }),
      oddlyShaped({ s: 'updated', k: [0, 0, 'b', 'c'] }),
      oddlyShaped({ s: 'title', k: [0, 0, 'b\u0000', 'c'] }),
      oddlyShaped({ s: 'title', k: [Infinity, 0, 'b', 'c'] }),
      oddlyShaped(['title']),
      'A'.repeat(5000),
    ]) {
      expect(refused({ cursor }), cursor.slice(0, 30)).toMatchObject({ code: 'INVALID_PAGING' });
    }
    expect(decodeCatalogCursor(good, 'title')).toEqual({ keys: [0, 0, 'Product 1', '7890000000001'] });
    expect(decodeCatalogCursor(good, 'updated')).toBeNull();
  });

  it('escapes LIKE wildcards and the escape character so a search is a literal text, never a pattern', () => {
    expect(ok({ q: '100%' }).tokens).toEqual(['100\\%']);
    expect(ok({ q: 'a_b' }).tokens).toEqual(['a\\_b']);
    expect(ok({ q: 'back\\slash' }).tokens).toEqual(['back\\\\slash']);
    expect(ok({ q: '%_\\' }).tokens).toEqual(['\\%\\_\\\\']);
  });

  it('searches every word, ignoring case and accents, with at most eight words', () => {
    expect(ok({ q: '  CAFÉ   Grinder ' }).tokens).toEqual(['cafe', 'grinder']);
    expect(ok({ q: 'Coração' }).tokens).toEqual(['coracao']);
    expect(ok({ q: '   ' }).tokens).toEqual([]);
  });

  it('accepts eight words and refuses a ninth with 400 instead of silently dropping the tail', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    expect(ok({ q: words(8) }).tokens).toHaveLength(8);
    for (const q of [words(9), words(12), `${words(8)}\t\u00a0extra`]) {
      expect(refused({ q }), q).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
    }
    // the same on select-all, which reads the same filter
    expect(refused({ q: words(9), tab: 'review' })).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
  });

  it('reads a GTIN typed with spaces, dashes or dots as digits', () => {
    expect(ok({ q: '7891 2345-67895' }).digits).toBe('7891234567895');
    expect(ok({ q: '7891.2345.67895' }).digits).toBe('7891234567895');
    expect(ok({ q: 'jbl 510' }).digits).toBe('');
    expect(ok({ q: '12' }).digits).toBe('');
  });

  it('refuses control characters (NUL would make Postgres fail) and over-long text', () => {
    for (const input of [
      { q: 'a\u0000b' },
      { q: 'tab\there' },
      { category: 'x\u0000' },
      { q: 'x'.repeat(201) },
      { category: 'x'.repeat(201) },
    ]) {
      expect(refused(input)).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
    }
  });
});

describe('GET /api/catalog/products', () => {
  it('is guarded by catalog.read: 401 without identity, 403 without the capability, and no query runs', async () => {
    const m = mount();
    expect(m.routes.find((r) => r.path === '/api/catalog/products')!.handlers[0]).toHaveProperty(
      'capability',
      'catalog.read'
    );
    expect((await m.get({}, {})).status).toBe(401);
    installAuthz(fakeAuthz([], false));
    const denied = await m.get();
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'FORBIDDEN', capability: 'catalog.read' });
    expect(m.dataCalls()).toEqual([]);
  });

  it('answers rows as the ui-spec DTO, the facets of every tab, the total of the chosen tab and the signals flag', async () => {
    const m = mount();
    m.fake.rows = [
      listRow(1, {
        workflow_state: 'REOPENED',
        reason_code: 'RE_ENRICHED',
        reason_params: { at: '2026-12-02T00:00:00Z' },
        published_run_id: 'run-9',
        exception_code: 'BLANK_SCREENSHOT',
        images_to_check: true,
        image_count: 3,
        image_issue_count: 1,
        primary_image_id: 'abc 123',
        impact_pct: 88,
        impact_metric: 'margin',
        signal_date: '2026-11-30',
      }),
      listRow(2, { required_count: null, filled_required_count: null, required_coverage: null, quality_score: null }),
    ];
    const reply = await m.get({ tab: 'review' });
    expect(reply.status).toBe(200);
    const body = reply.body as Record<string, any>;
    expect(body.rows[0]).toEqual({
      ean: '7890000000001',
      productId: 'p-1',
      title: 'Product 1',
      brand: 'JBL',
      category: 'Headphones',
      subcategory: 'Wireless',
      workflow: {
        state: 'REOPENED',
        since: '2026-12-01T10:00:00.000Z',
        reason: { code: 'RE_ENRICHED', params: { at: '2026-12-02T00:00:00Z' } },
        publishedRunId: 'run-9',
        flags: {
          previouslyEnriched: true,
          exception: { code: 'BLANK_SCREENSHOT' },
          imagesToCheck: true,
          staleSource: false,
        },
        blockers: [],
      },
      requiredCovered: 7,
      requiredTotal: 9,
      requiredCoverage: 77.8,
      qualityScore: 0.91,
      images: {
        count: 3,
        issueCount: 1,
        primaryThumbUrl: '/api/products/7890000000001/images/abc%20123/file/thumb',
      },
      impact: { score: 88, metric: 'margin', signalDate: '2026-11-30' },
      updatedAt: '2026-12-01T09:00:00.000Z',
    });
    // never measured is null, never zero; no signal means no impact key at all
    expect(body.rows[1]).toMatchObject({ requiredCovered: null, requiredTotal: null, requiredCoverage: null });
    expect(body.rows[1].qualityScore).toBeNull();
    expect(body.rows[1]).not.toHaveProperty('impact');
    expect(body.rows[1].images).toEqual({ count: 0, issueCount: 0, primaryThumbUrl: null });
    expect(body.rows[1].workflow).not.toHaveProperty('reason');
    expect(body.rows[1].workflow.flags).not.toHaveProperty('exception');
    expect(body.facets.tabs).toEqual({
      all: 19,
      not_enriched: 3,
      enriching: 1,
      review: 8,
      approved: 1,
      published: 5,
      rejected: 1,
    });
    expect(body.facets.subs).toEqual({ awaiting: 4, in_review: 2, reopened: 2 });
    expect(body.facets.states.AWAITING_REVIEW).toBe(4);
    expect(body.total).toBe(8);
    expect(body.signals).toEqual({ available: true });
    expect(body.nextCursor).toBeNull();
    expect(body.view).toBe('list');
  });

  it('totals the sub-chip, not the whole tab', async () => {
    const m = mount();
    const body = (await m.get({ tab: 'review', sub: 'reopened' })).body as Record<string, any>;
    expect(body.total).toBe(2);
  });

  it('asks for one row more than the page and answers nextCursor from the last row of the page', async () => {
    const m = mount();
    m.fake.rows = [1, 2, 3].map((n) => listRow(n, { k3: `T${n}`, k4: `E${n}` }));
    const reply = await m.get({ limit: '2' });
    const body = reply.body as Record<string, any>;
    expect(body.rows.map((r: any) => r.ean)).toEqual(['7890000000001', '7890000000002']);
    expect(decodeCatalogCursor(body.nextCursor, 'title')).toEqual({ keys: [0, 0, 'T2', 'E2'] });
    const list = m.dataCalls().find((c) => c.text.includes('AS k1'))!;
    expect(list.params).toContain(3); // limit + 1
  });

  it('passes the search escaped and the tab as states, never concatenated into the SQL', async () => {
    const m = mount();
    await m.get({ q: "100%_off\\ ' OR 1=1 --", tab: 'review', category: "Fish'n'Chips" });
    for (const call of m.dataCalls()) {
      expect(call.text).not.toContain('OR 1=1');
      expect(call.text).not.toContain("Fish'n'Chips");
    }
    const list = m.dataCalls().find((c) => c.text.includes('AS k1'))!;
    expect(list.params).toContainEqual(['100\\%\\_off\\\\', "'", 'or', '1=1', '--']);
    expect(list.params).toContainEqual(['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']);
    expect(list.params).toContain("Fish'n'Chips");
  });

  it('refuses bad paging with 400, never 500, and runs no query', async () => {
    const m = mount();
    for (const query of [{ limit: 'abc' }, { limit: '-3' }, { limit: '5000' }, { cursor: '###' }]) {
      const reply = await m.get(query);
      expect(reply.status, JSON.stringify(query)).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_PAGING' });
    }
    const other = await m.get({ tab: 'bogus' });
    expect(other.status).toBe(400);
    expect(other.body).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
    expect(m.dataCalls()).toEqual([]);
  });

  it('answers sort=impact only when signal rows exist: otherwise 400 SIGNALS_UNAVAILABLE and no list query', async () => {
    const m = mount();
    m.fake.facets = { ...FACETS, signals_available: false };
    const reply = await m.get({ sort: 'impact' });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ code: 'SIGNALS_UNAVAILABLE' });
    expect(m.dataCalls().some((c) => c.text.includes('AS k1'))).toBe(false);
    // other sorts still work without signals, and say so
    const plain = await m.get({ sort: 'title' });
    expect(plain.status).toBe(200);
    expect((plain.body as any).signals).toEqual({ available: false });
    m.fake.facets = FACETS;
    expect((await m.get({ sort: 'impact' })).status).toBe(200);
  });

  it('reads the signal and image tables through empty stand-ins until they exist', async () => {
    const m = mount();
    m.fake.tables = { signal: false, image: false };
    await m.get();
    const list = m.dataCalls().find((c) => c.text.includes('AS k1'))!;
    expect(list.text).not.toMatch(/product_signal|product_image/);
    expect(list.text).toContain('WHERE FALSE');
    m.fake.tables = { signal: true, image: true };
    await m.get();
    const later = m
      .dataCalls()
      .filter((c) => c.text.includes('AS k1'))
      .slice(-1)[0]!;
    expect(later.text).toContain('.product_signal');
    expect(later.text).toContain('.product_image');
  });

  it('turns a database failure into 500 CATALOG_LOAD_FAILED without leaking the error', async () => {
    const m = mount();
    m.fake.fail = true;
    const reply = await m.get();
    expect(reply.status).toBe(500);
    expect(reply.body).toMatchObject({ code: 'CATALOG_LOAD_FAILED' });
    expect(JSON.stringify(reply.body)).not.toContain('lakebase.internal');
  });
});

describe('POST /api/catalog/select-all', () => {
  it('is guarded by catalog.read', () => {
    const m = mount();
    expect(m.routes.find((r) => r.path === '/api/catalog/select-all')!.handlers[0]).toHaveProperty(
      'capability',
      'catalog.read'
    );
  });

  it('answers the GTINs of the filter, capped at ENRICHMENT_MAX_PRODUCTS, and says it was capped', async () => {
    const m = mount({ env: { ENRICHMENT_MAX_PRODUCTS: '3' } });
    m.fake.selectAll = { eans: ['1', '2', '3'], matching: 10, open_count: 2 };
    const reply = await m.selectAll({ tab: 'review', q: 'jbl' });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ eans: ['1', '2', '3'], matching: 10, openCount: 2, cap: 3, capped: true });
    const call = m.dataCalls().find((c) => c.text.includes('AS eans'))!;
    expect(call.params).toContain(3);
  });

  it('is not capped when everything selectable fits', async () => {
    const m = mount({ env: { ENRICHMENT_MAX_PRODUCTS: '5' } });
    m.fake.selectAll = { eans: ['1', '2'], matching: 3, open_count: 1 };
    expect((await m.selectAll({})).body).toMatchObject({ capped: false, cap: 5, matching: 3, openCount: 1 });
  });

  it('never exceeds the hard cap of the enrichment config, even if the database returned more', async () => {
    const m = mount({ env: { ENRICHMENT_MAX_PRODUCTS: '2' } });
    m.fake.selectAll = { eans: ['1', '2', '3', '4'], matching: 4, open_count: 0 };
    const body = (await m.selectAll({})).body as Record<string, any>;
    expect(body.eans).toEqual(['1', '2']);
    expect(body.capped).toBe(true);
  });

  it('refuses a body that is not a filter with 400 and runs no query', async () => {
    const m = mount();
    for (const body of [null, 'x', [], { tab: 'bogus' }, { q: 7 }, { q: 'a\u0000' }, { sub: 'awaiting' }]) {
      const reply = await m.selectAll(body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_CATALOG_QUERY' });
    }
    expect(m.dataCalls()).toEqual([]);
  });
});

describe('GET /api/catalog/overview', () => {
  it('answers states, flags, the queue, review-first, exceptions, coverage, freshness and the signals flag', async () => {
    const m = mount();
    m.fake.facets = FACETS;
    m.fake.overview = {
      product_count: 19,
      not_enriched_count: 3,
      enriching_count: 1,
      awaiting_review_count: 4,
      in_review_count: 2,
      approved_count: 1,
      published_count: 5,
      reopened_count: 2,
      rejected_count: 1,
      previously_enriched_count: 16,
      exception_count: 2,
      images_to_check_count: 0,
      stale_source_count: 0,
      last_updated_at: new Date('2026-12-01T09:00:00Z'),
      exceptions: [{ code: 'BLANK_SCREENSHOT', count: 2 }],
      coverage: [{ category: 'Headphones', products: 10, enriched: 8, averageCoverage: 81.5 }],
      signals_available: true,
    };
    m.fake.rows = [listRow(1, { impact_pct: 90, impact_metric: 'margin', signal_date: '2026-11-30' }), listRow(2)];
    const reply = await m.overview();
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      total: 19,
      states: {
        NOT_ENRICHED: 3,
        ENRICHING: 1,
        AWAITING_REVIEW: 4,
        IN_REVIEW: 2,
        APPROVED: 1,
        PUBLISHED: 5,
        REOPENED: 2,
        REJECTED: 1,
      },
      flags: { previouslyEnriched: 16, exception: 2, imagesToCheck: 0, staleSource: 0 },
      queue: { total: 8, nextEan: '7890000000001' },
      exceptions: [{ code: 'BLANK_SCREENSHOT', count: 2 }],
      coverage: [{ category: 'Headphones', products: 10, enriched: 8, averageCoverage: 81.5 }],
      updatedAt: '2026-12-01T09:00:00.000Z',
      signals: { available: true },
    });
    const body = reply.body as Record<string, any>;
    expect(body.reviewFirst).toHaveLength(2);
    expect(body.reviewFirst[0].impact).toEqual({ score: 90, metric: 'margin', signalDate: '2026-11-30' });
  });

  it('has an empty queue without a next product when nobody owes a decision, and no freshness before any run', async () => {
    const m = mount();
    m.fake.overview = {
      product_count: 2,
      not_enriched_count: 2,
      exceptions: null,
      coverage: null,
      last_updated_at: null,
      signals_available: false,
    };
    m.fake.rows = [];
    const body = (await m.overview()).body as Record<string, any>;
    expect(body.queue).toEqual({ total: 0, nextEan: null });
    expect(body.reviewFirst).toEqual([]);
    expect(body.exceptions).toEqual([]);
    expect(body.coverage).toEqual([]);
    expect(body.updatedAt).toBeNull();
    expect(body.states.REJECTED).toBe(0);
    expect(body.signals).toEqual({ available: false });
  });

  it('orders review-first by impact when signals exist and by the oldest wait when they do not', async () => {
    const m = mount();
    m.fake.overview = { signals_available: true, exceptions: [], coverage: [] };
    await m.overview();
    const withSignals = m.dataCalls().find((c) => c.text.includes('AS k1'))!;
    expect(withSignals.params).toContain('impact');
    m.fake.calls.length = 0;
    m.fake.overview = { signals_available: false, exceptions: [], coverage: [] };
    await m.overview();
    const without = m.dataCalls().find((c) => c.text.includes('AS k1'))!;
    expect(without.params).toContain('oldest');
    expect(without.params).not.toContain('impact');
  });
});

describe('before the first enrichment run', () => {
  const schemas = { serving: '"brickfill_serving"', results: '"enrichment"', app: '"brickfill_app"' };
  const tables = { workItem: false, publication: false, signal: false, image: false };

  it('lists the synced catalog over empty stand-ins when the results schema does not exist yet', () => {
    const queries = loadCatalogQueries(join(__dirname, '..', '..', 'config', 'lakebase-queries'), schemas, tables);
    for (const [name, query] of Object.entries(queries)) {
      expect(query.text, name).not.toContain('{{');
      const fallback = query.beforeFirstRun;
      expect(fallback, name).toBeTruthy();
      expect(fallback!.text, name).not.toContain('"enrichment".');
      expect(fallback!.text, name).toContain('"brickfill_serving".products');
      expect(fallback!.parameters, name).toEqual(query.parameters);
    }
  });
});
