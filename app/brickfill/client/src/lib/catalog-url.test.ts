import { describe, expect, it } from 'vitest';
import {
  CATALOG_SORTS,
  CATALOG_TABS,
  DEFAULT_CATALOG_VIEW,
  activeFilters,
  catalogHref,
  normalizeSearch,
  parseCatalogSearch,
  isCurrentAddress,
  serializeCatalogView,
  toProductsQuery,
  toSelectAllBody,
  hasMoreToTheRight,
  viewForState,
  withoutFilter,
  type CatalogView,
} from './catalog-url';

const view = (patch: Partial<CatalogView> = {}): CatalogView => ({ ...DEFAULT_CATALOG_VIEW, ...patch });

describe('catalog URL (de)serialization', () => {
  it('has the seven tabs of the spec, in order', () => {
    expect(CATALOG_TABS).toEqual(['all', 'not_enriched', 'enriching', 'review', 'approved', 'published', 'rejected']);
  });

  it('an empty URL is the default view and the default view is an empty URL', () => {
    expect(parseCatalogSearch('')).toEqual(DEFAULT_CATALOG_VIEW);
    expect(serializeCatalogView(DEFAULT_CATALOG_VIEW)).toBe('');
  });

  it('round-trips every filter: the link reproduces the view', () => {
    const full = view({
      tab: 'review',
      sub: 'reopened',
      q: 'jbl tune 510',
      category: 'Headphones & Earbuds',
      sort: 'coverage',
      view: 'gallery',
    });
    const url = serializeCatalogView(full);
    expect(url).toBe(
      'tab=review&sub=reopened&q=jbl+tune+510&category=Headphones+%26+Earbuds&sort=coverage&view=gallery'
    );
    expect(parseCatalogSearch(url)).toEqual(full);
    expect(parseCatalogSearch(`?${url}`)).toEqual(full);
    expect(parseCatalogSearch(new URLSearchParams(url))).toEqual(full);
  });

  it('round-trips every tab and every sort', () => {
    for (const tab of CATALOG_TABS) {
      expect(parseCatalogSearch(serializeCatalogView(view({ tab })))).toEqual(view({ tab }));
    }
    for (const sort of CATALOG_SORTS) {
      expect(parseCatalogSearch(serializeCatalogView(view({ sort })))).toEqual(view({ sort }));
    }
  });

  it('round-trips text with accents, ampersands, plus signs and unicode', () => {
    const odd = view({ q: 'Fone de ouvido + estojo & cabo 100%', category: 'Eletrodomésticos' });
    expect(parseCatalogSearch(serializeCatalogView(odd))).toEqual(odd);
  });

  it('omits the values that are the default', () => {
    expect(serializeCatalogView(view({ tab: 'all', sort: 'title', view: 'list' }))).toBe('');
    expect(serializeCatalogView(view({ tab: 'approved' }))).toBe('tab=approved');
  });

  it('a sub-chip only exists inside the review tab', () => {
    expect(parseCatalogSearch('tab=approved&sub=awaiting').sub).toBeNull();
    expect(parseCatalogSearch('sub=awaiting').sub).toBeNull();
    expect(serializeCatalogView(view({ tab: 'approved', sub: 'awaiting' }))).toBe('tab=approved');
    expect(parseCatalogSearch('tab=review&sub=in_review').sub).toBe('in_review');
  });

  it('reads hostile or malformed input as the default, never throws', () => {
    expect(parseCatalogSearch('tab=nope&sub=x&sort=;drop&view=3d')).toEqual(DEFAULT_CATALOG_VIEW);
    expect(parseCatalogSearch('tab=review&tab=approved').tab).toBe('review');
    expect(parseCatalogSearch('q=%00%01bad').q).toBe('bad');
    expect(parseCatalogSearch('q=' + 'a'.repeat(5000)).q.length).toBeLessThanOrEqual(200);
    expect(parseCatalogSearch('category=' + 'b'.repeat(5000)).category.length).toBeLessThanOrEqual(200);
    expect(() => parseCatalogSearch('%E0%A4%A')).not.toThrow();
  });

  it('keeps old 0.4.x links working (status, review)', () => {
    expect(parseCatalogSearch('status=REVIEW_REQUIRED').tab).toBe('review');
    expect(parseCatalogSearch('status=PENDING').tab).toBe('not_enriched');
    expect(parseCatalogSearch('review=AWAITING')).toMatchObject({ tab: 'review', sub: 'awaiting' });
    expect(parseCatalogSearch('review=APPROVED').tab).toBe('approved');
    // the new parameter wins over the legacy one
    expect(parseCatalogSearch('tab=published&status=REVIEW_REQUIRED').tab).toBe('published');
  });
});

describe('catalogHref (links of the Overview)', () => {
  it('builds /catalog links and leaves defaults out', () => {
    expect(catalogHref({})).toBe('/catalog');
    expect(catalogHref({ tab: 'not_enriched' })).toBe('/catalog?tab=not_enriched');
    expect(catalogHref({ tab: 'review', sub: 'awaiting', sort: 'impact' })).toBe(
      '/catalog?tab=review&sub=awaiting&sort=impact'
    );
    expect(catalogHref({ category: 'Blenders' })).toBe('/catalog?category=Blenders');
  });
});

describe('Postel search', () => {
  it('collapses whitespace and strips control characters', () => {
    expect(normalizeSearch('  jbl   tune \t510\u0000 ').q).toBe('jbl tune 510');
  });

  it('reads a GTIN typed with spaces, hyphens or dots', () => {
    expect(normalizeSearch('7891 2345-67895')).toEqual({ q: '7891 2345-67895', gtin: '7891234567895' });
    expect(normalizeSearch('7891.2345.67895').gtin).toBe('7891234567895');
    expect(normalizeSearch('0789123456789').gtin).toBe('0789123456789');
  });

  it('does not read names, short numbers or mixed text as a GTIN', () => {
    expect(normalizeSearch('jbl 510').gtin).toBeNull();
    expect(normalizeSearch('12').gtin).toBeNull();
    expect(normalizeSearch('510bt 7891').gtin).toBeNull();
    expect(normalizeSearch('').gtin).toBeNull();
  });

  it('keeps accents as typed (the server folds both sides) and caps the length', () => {
    expect(normalizeSearch('Eletrodomésticos').q).toBe('Eletrodomésticos');
    expect(normalizeSearch('x'.repeat(900)).q).toHaveLength(200);
  });
});

describe('what the server is asked', () => {
  it('products query carries the filters, the page size and the cursor', () => {
    const query = new URLSearchParams(
      toProductsQuery(view({ tab: 'review', sub: 'awaiting', q: '7891 2345-67895', sort: 'impact' }), {
        cursor: 'abc_-1',
        limit: 50,
      })
    );
    expect(Object.fromEntries(query)).toEqual({
      tab: 'review',
      sub: 'awaiting',
      q: '7891 2345-67895',
      sort: 'impact',
      view: 'list',
      limit: '50',
      cursor: 'abc_-1',
    });
  });

  it('leaves empty filters and the first cursor out', () => {
    const query = new URLSearchParams(toProductsQuery(DEFAULT_CATALOG_VIEW, { limit: 50 }));
    expect(Object.fromEntries(query)).toEqual({ tab: 'all', sort: 'title', view: 'list', limit: '50' });
  });

  it('select-all sends only the filter, never sort, view or cursor', () => {
    expect(
      toSelectAllBody(view({ tab: 'review', sub: 'reopened', q: 'jbl', category: 'Headphones', sort: 'coverage' }))
    ).toEqual({
      tab: 'review',
      sub: 'reopened',
      q: 'jbl',
      category: 'Headphones',
    });
    expect(toSelectAllBody(DEFAULT_CATALOG_VIEW)).toEqual({ tab: 'all' });
  });
});

describe('active filters (removable chips)', () => {
  it('lists what narrows the list, not how it is ordered', () => {
    expect(activeFilters(DEFAULT_CATALOG_VIEW)).toEqual([]);
    expect(activeFilters(view({ sort: 'coverage', view: 'gallery' }))).toEqual([]);
    expect(
      activeFilters(view({ tab: 'review', sub: 'awaiting', q: 'jbl', category: 'Phones' })).map((f) => f.key)
    ).toEqual(['tab', 'sub', 'q', 'category']);
  });

  it('removing one filter leaves the others; removing the tab drops the sub-chip too', () => {
    const base = view({ tab: 'review', sub: 'awaiting', q: 'jbl', category: 'Phones' });
    expect(withoutFilter(base, 'q')).toEqual({ ...base, q: '' });
    expect(withoutFilter(base, 'category')).toEqual({ ...base, category: '' });
    expect(withoutFilter(base, 'sub')).toEqual({ ...base, sub: null });
    expect(withoutFilter(base, 'tab')).toEqual({ ...base, tab: 'all', sub: null });
  });
});

describe('viewForState (every Overview number links to a filtered catalog)', () => {
  it('maps each of the eight states to the tab and chip that list exactly it', () => {
    expect(viewForState('NOT_ENRICHED')).toEqual({ tab: 'not_enriched', sub: null });
    expect(viewForState('AWAITING_REVIEW')).toEqual({ tab: 'review', sub: 'awaiting' });
    expect(viewForState('IN_REVIEW')).toEqual({ tab: 'review', sub: 'in_review' });
    expect(viewForState('REOPENED')).toEqual({ tab: 'review', sub: 'reopened' });
    expect(viewForState('PUBLISHED')).toEqual({ tab: 'published', sub: null });
    expect(viewForState('REJECTED')).toEqual({ tab: 'rejected', sub: null });
    expect(viewForState('APPROVED')).toEqual({ tab: 'approved', sub: null });
    expect(viewForState('ENRICHING')).toEqual({ tab: 'enriching', sub: null });
  });

  it('every link it makes reads back to the same view', () => {
    for (const state of [
      'NOT_ENRICHED',
      'ENRICHING',
      'AWAITING_REVIEW',
      'IN_REVIEW',
      'APPROVED',
      'PUBLISHED',
      'REOPENED',
      'REJECTED',
    ]) {
      const target = viewForState(state)!;
      expect(parseCatalogSearch(catalogHref(target).split('?')[1] ?? '')).toEqual({
        ...DEFAULT_CATALOG_VIEW,
        ...target,
      });
    }
  });

  it('an unknown state has no link', () => {
    expect(viewForState('FUTURE_STATE')).toBeNull();
  });
});

describe('hasMoreToTheRight (the fade of the scrolling state tabs)', () => {
  it('is true while tabs are hidden past the right edge', () => {
    expect(hasMoreToTheRight({ scrollLeft: 0, clientWidth: 358, scrollWidth: 734 })).toBe(true);
    expect(hasMoreToTheRight({ scrollLeft: 300, clientWidth: 358, scrollWidth: 734 })).toBe(true);
  });
  it('is false at the end (sub-pixel scroll positions included) and when everything fits', () => {
    expect(hasMoreToTheRight({ scrollLeft: 376, clientWidth: 358, scrollWidth: 734 })).toBe(false);
    expect(hasMoreToTheRight({ scrollLeft: 375.4, clientWidth: 358, scrollWidth: 734 })).toBe(false);
    expect(hasMoreToTheRight({ scrollLeft: 0, clientWidth: 1100, scrollWidth: 1100 })).toBe(false);
  });
});

describe('isCurrentAddress (one history entry per change of the view)', () => {
  it('is true for the query the address already has, with or without the question mark', () => {
    expect(isCurrentAddress('tab=approved', '?tab=approved')).toBe(true);
    expect(isCurrentAddress('tab=approved', 'tab=approved')).toBe(true);
  });
  it('treats the default view as the empty address', () => {
    expect(isCurrentAddress('', '')).toBe(true);
    expect(isCurrentAddress('', '?')).toBe(true);
  });
  it('is false for any other target', () => {
    expect(isCurrentAddress('tab=rejected', '?tab=approved')).toBe(false);
    expect(isCurrentAddress('', '?tab=approved')).toBe(false);
    expect(isCurrentAddress('tab=approved', '')).toBe(false);
  });
});
