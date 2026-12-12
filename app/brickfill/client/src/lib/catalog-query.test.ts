import { describe, expect, it } from 'vitest';
import {
  createRequestGuard,
  deselectEans,
  flowSegments,
  isStale,
  parseCatalogOverview,
  parseCatalogPage,
  parseCatalogProduct,
  parseSelectAll,
  reviewFirstMode,
  selectEans,
  toggleEan,
} from './catalog-query';

/** A row as GET /api/catalog/products returns it (server/routes/catalog-list-routes.ts, productDto). */
const row = (patch: Record<string, unknown> = {}) => ({
  ean: '7891234567895',
  productId: 'p-1',
  title: 'JBL Tune 510BT',
  brand: 'JBL',
  category: 'Headphones',
  subcategory: null,
  workflow: {
    state: 'AWAITING_REVIEW',
    since: '2026-12-09T10:00:00.000Z',
    publishedRunId: null,
    flags: { previouslyEnriched: false, imagesToCheck: false, staleSource: false },
    blockers: [],
  },
  requiredCovered: 7,
  requiredTotal: 9,
  requiredCoverage: 77.8,
  qualityScore: 91,
  images: { count: 0, issueCount: 0, primaryThumbUrl: null },
  updatedAt: '2026-12-09T10:00:00.000Z',
  ...patch,
});

describe('parseCatalogProduct', () => {
  it('reads the row, with the workflow parsed by the one vocabulary module', () => {
    const product = parseCatalogProduct(row());
    expect(product).toMatchObject({
      ean: '7891234567895',
      title: 'JBL Tune 510BT',
      brand: 'JBL',
      category: 'Headphones',
      requiredCovered: 7,
      requiredTotal: 9,
      images: { count: 0, issueCount: 0, primaryThumbUrl: null },
      impact: null,
    });
    expect(product?.workflow?.state).toBe('AWAITING_REVIEW');
  });

  it('reads impact only when the row has it', () => {
    expect(
      parseCatalogProduct(row({ impact: { score: 87, metric: 'margin', signalDate: '2026-11-30' } }))?.impact
    ).toEqual({
      score: 87,
      metric: 'margin',
      signalDate: '2026-11-30',
    });
    expect(parseCatalogProduct(row({ impact: { score: 'x' } }))?.impact).toBeNull();
  });

  it('never-measured numbers stay null (a dash on screen, not 0)', () => {
    const product = parseCatalogProduct(row({ requiredCovered: null, requiredTotal: null, requiredCoverage: null }));
    expect(product).toMatchObject({ requiredCovered: null, requiredTotal: null, requiredCoverage: null });
  });

  it('ignores unknown fields, tolerates missing images, and drops rows with no GTIN', () => {
    expect(parseCatalogProduct({ ...row(), futureField: 1, images: undefined })?.images).toEqual({
      count: 0,
      issueCount: 0,
      primaryThumbUrl: null,
      // the list does not send the view of the primary picture: it is the front, and the cover
      primaryRole: 'FRONT',
      primaryPosition: 1,
    });
    expect(parseCatalogProduct(row({ ean: '' }))).toBeNull();
    expect(parseCatalogProduct(row({ ean: undefined }))).toBeNull();
    expect(parseCatalogProduct(null)).toBeNull();
    expect(parseCatalogProduct('x')).toBeNull();
  });

  it('only keeps a same-origin thumbnail URL', () => {
    const own = '/api/products/789/images/i1/file/thumb';
    expect(
      parseCatalogProduct(row({ images: { count: 1, issueCount: 0, primaryThumbUrl: own } }))?.images.primaryThumbUrl
    ).toBe(own);
    for (const hostile of [
      'https://evil.example/x.png',
      '//evil.example/x.png',
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
    ]) {
      expect(
        parseCatalogProduct(row({ images: { count: 1, primaryThumbUrl: hostile } }))?.images.primaryThumbUrl
      ).toBeNull();
    }
  });
});

describe('parseCatalogPage', () => {
  const body = {
    rows: [row(), row({ ean: '7890000000001' })],
    nextCursor: 'abc',
    total: 48,
    facets: {
      tabs: { all: 100, not_enriched: 30, enriching: 2, review: 48, approved: 5, published: 14, rejected: 1 },
      subs: { awaiting: 31, in_review: 9, reopened: 8 },
    },
    signals: { available: true },
    view: 'list',
  };

  it('reads rows, cursor, total, tab counts, sub counts and signals', () => {
    const page = parseCatalogPage(body);
    expect(page.rows).toHaveLength(2);
    expect(page.nextCursor).toBe('abc');
    expect(page.total).toBe(48);
    expect(page.tabs.review).toBe(48);
    expect(page.subs.reopened).toBe(8);
    expect(page.signalsAvailable).toBe(true);
  });

  it('skips a malformed row instead of failing the page', () => {
    const page = parseCatalogPage({ ...body, rows: [row(), { nope: true }, null] });
    expect(page.rows).toHaveLength(1);
  });

  it('is tolerant: an empty or odd body is an empty page with zero counts and no signals', () => {
    for (const odd of [{}, null, [], 'x', { rows: 'x', facets: 3 }]) {
      const page = parseCatalogPage(odd);
      expect(page.rows).toEqual([]);
      expect(page.nextCursor).toBeNull();
      expect(page.total).toBe(0);
      expect(page.tabs.all).toBe(0);
      expect(page.subs.awaiting).toBe(0);
      expect(page.signalsAvailable).toBe(false);
    }
  });

  it('a negative or fractional count is read as zero (never drawn)', () => {
    expect(parseCatalogPage({ ...body, total: -4 }).total).toBe(0);
    expect(parseCatalogPage({ ...body, total: 'many' }).total).toBe(0);
  });
});

describe('parseCatalogOverview', () => {
  const body = {
    total: 10,
    states: {
      NOT_ENRICHED: 4,
      ENRICHING: 1,
      AWAITING_REVIEW: 2,
      IN_REVIEW: 1,
      APPROVED: 1,
      PUBLISHED: 1,
      REOPENED: 0,
      REJECTED: 0,
    },
    flags: { previouslyEnriched: 3, exception: 2, imagesToCheck: 0, staleSource: 0 },
    queue: { total: 3, nextEan: '7891234567895' },
    reviewFirst: [row()],
    exceptions: [{ code: 'BLANK_SCREENSHOT', count: 2 }],
    coverage: [
      { category: 'Headphones', products: 6, enriched: 4, averageCoverage: 82.5 },
      { category: '', products: 4, enriched: 0, averageCoverage: null },
    ],
    updatedAt: '2026-12-12T14:40:00.000Z',
    signals: { available: false },
  };

  it('reads the numbers, queue, rows, exceptions and coverage as served (current only)', () => {
    const overview = parseCatalogOverview(body);
    expect(overview.total).toBe(10);
    expect(overview.states.AWAITING_REVIEW).toBe(2);
    expect(overview.queue).toEqual({ total: 3, nextEan: '7891234567895' });
    expect(overview.reviewFirst).toHaveLength(1);
    expect(overview.exceptions).toEqual([{ code: 'BLANK_SCREENSHOT', count: 2 }]);
    expect(overview.coverage[0]).toEqual({ category: 'Headphones', products: 6, enriched: 4, averageCoverage: 82.5 });
    expect(overview.coverage[1]?.averageCoverage).toBeNull();
    expect(overview.updatedAt).toBe('2026-12-12T14:40:00.000Z');
    expect(overview.signalsAvailable).toBe(false);
  });

  it('is tolerant of a missing or odd body', () => {
    for (const odd of [{}, null, 'x', { states: 4, coverage: 'x', exceptions: [{ code: 1 }, null] }]) {
      const overview = parseCatalogOverview(odd);
      expect(overview.total).toBe(0);
      expect(overview.states.NOT_ENRICHED).toBe(0);
      expect(overview.queue).toEqual({ total: 0, nextEan: null });
      expect(overview.reviewFirst).toEqual([]);
      expect(overview.exceptions).toEqual([]);
      expect(overview.coverage).toEqual([]);
      expect(overview.updatedAt).toBeNull();
    }
  });

  it('"Review first" is by impact only when signals exist, oldest first otherwise', () => {
    expect(reviewFirstMode(parseCatalogOverview(body))).toBe('oldest');
    expect(reviewFirstMode(parseCatalogOverview({ ...body, signals: { available: true } }))).toBe('impact');
  });
});

describe('parseSelectAll', () => {
  it('reads the GTINs, the matching count, what was left out and the cap', () => {
    expect(parseSelectAll({ eans: ['1', '2'], matching: 38, openCount: 1, cap: 50, capped: false })).toEqual({
      eans: ['1', '2'],
      matching: 38,
      openCount: 1,
      cap: 50,
      capped: false,
    });
  });

  it('is tolerant', () => {
    expect(parseSelectAll({ eans: [1, '', 'x'], capped: 'yes' })).toEqual({
      eans: ['x'],
      matching: 0,
      openCount: 0,
      cap: 0,
      capped: false,
    });
    expect(parseSelectAll(null).eans).toEqual([]);
  });
});

describe('selection (capped, kept across loads)', () => {
  it('toggles one product and stops at the cap', () => {
    expect(toggleEan([], 'a', 2)).toEqual(['a']);
    expect(toggleEan(['a'], 'a', 2)).toEqual([]);
    expect(toggleEan(['a', 'b'], 'c', 2)).toEqual(['a', 'b']);
  });

  it('selects a page without duplicates and within the cap, keeping earlier picks first', () => {
    expect(selectEans(['a'], ['a', 'b', 'c'], 10)).toEqual(['a', 'b', 'c']);
    expect(selectEans(['a'], ['b', 'c', 'd'], 3)).toEqual(['a', 'b', 'c']);
  });

  it('deselects a page and keeps the picks of other pages', () => {
    expect(deselectEans(['a', 'b', 'c'], ['b', 'c', 'z'])).toEqual(['a']);
  });
});

describe('flow bar segments', () => {
  const states = {
    NOT_ENRICHED: 50,
    ENRICHING: 0,
    AWAITING_REVIEW: 25,
    IN_REVIEW: 0,
    APPROVED: 5,
    PUBLISHED: 20,
    REOPENED: 0,
    REJECTED: 0,
  };

  it('keeps the lifecycle order, drops empty states and shares add up to one', () => {
    const segments = flowSegments(states);
    expect(segments.map((s) => s.state)).toEqual(['NOT_ENRICHED', 'AWAITING_REVIEW', 'APPROVED', 'PUBLISHED']);
    expect(segments.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(1);
    expect(segments[0]?.share).toBeCloseTo(0.5);
  });

  it('is empty when there are no products', () => {
    expect(flowSegments({ ...states, NOT_ENRICHED: 0, AWAITING_REVIEW: 0, APPROVED: 0, PUBLISHED: 0 })).toEqual([]);
  });
});

describe('stale data note', () => {
  const now = new Date('2026-12-12T16:00:00Z').getTime();
  it('is stale after two hours', () => {
    expect(isStale('2026-12-12T13:59:00Z', now)).toBe(true);
    expect(isStale('2026-12-12T14:30:00Z', now)).toBe(false);
  });
  it('an unknown or invalid time is not called stale (no data is another message)', () => {
    expect(isStale(null, now)).toBe(false);
    expect(isStale('not a date', now)).toBe(false);
  });
});

describe('request guard (a late answer never overwrites a newer state)', () => {
  it('only the newest request is current', () => {
    const guard = createRequestGuard();
    const first = guard.next();
    expect(guard.isCurrent(first)).toBe(true);
    const second = guard.next();
    expect(guard.isCurrent(first)).toBe(false);
    expect(guard.isCurrent(second)).toBe(true);
  });

  it('invalidate() (a filter change, a manual pick, unmount) makes the one in flight stale', () => {
    const guard = createRequestGuard();
    const pending = guard.next();
    guard.invalidate();
    expect(guard.isCurrent(pending)).toBe(false);
    // a request started after the invalidation is current again
    expect(guard.isCurrent(guard.next())).toBe(true);
  });

  it('the select-all race: a response that arrives after the filter changed is dropped', async () => {
    const guard = createRequestGuard();
    let scope: string | null = null;
    let resolveLate!: (matching: string) => void;
    const late = new Promise<string>((resolve) => (resolveLate = resolve));
    const token = guard.next(); // select all on "All" (59 matching)
    const applied = late.then((matching) => {
      if (guard.isCurrent(token)) scope = matching;
    });
    guard.invalidate(); // the user switched to "Not enriched" (3) and the scope was reset
    resolveLate('first 50 of 59 matching');
    await applied;
    expect(scope).toBeNull();
  });
});
