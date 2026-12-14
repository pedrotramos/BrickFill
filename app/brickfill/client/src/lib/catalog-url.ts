/*
 * The catalog view as a URL (ui-spec §4.3): every filter lives in the query string, so any view is a link and the
 * back button restores it. This module is the one place that reads and writes it, and the one that turns a view into
 * what the server is asked (`GET /api/catalog/products`, `POST /api/catalog/select-all`). Reading is tolerant
 * (Postel): an unknown value falls back to the default instead of failing the page; writing is strict and leaves
 * defaults out, so equal views have equal URLs.
 */

export const CATALOG_TABS = [
  'all',
  'not_enriched',
  'enriching',
  'review',
  'approved',
  'published',
  'rejected',
] as const;
export type CatalogTab = (typeof CATALOG_TABS)[number];

/** The chips of the "Needs review" tab, one per state that tab groups. */
export const CATALOG_SUBS = ['awaiting', 'in_review', 'reopened'] as const;
export type CatalogSub = (typeof CATALOG_SUBS)[number];

/** The orders the server accepts; `impact` needs signal data (the server refuses it otherwise). */
export const CATALOG_SORTS = ['title', 'updated', 'coverage', 'quality_asc', 'quality_desc', 'impact'] as const;
export type CatalogSort = (typeof CATALOG_SORTS)[number];

export const CATALOG_VIEWS = ['list', 'gallery'] as const;
export type CatalogLayout = (typeof CATALOG_VIEWS)[number];

export interface CatalogView {
  tab: CatalogTab;
  sub: CatalogSub | null;
  /** The search as typed (cleaned), never a normalized GTIN: the server reads both. */
  q: string;
  /** A category name, as the catalog list filters by name. */
  category: string;
  sort: CatalogSort;
  view: CatalogLayout;
}

export const DEFAULT_CATALOG_VIEW: CatalogView = {
  tab: 'all',
  sub: null,
  q: '',
  category: '',
  sort: 'title',
  view: 'list',
};

/** What the server accepts as text: the same bound as its own check. */
export const MAX_SEARCH_LENGTH = 200;

// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const oneOf = <T extends string>(values: readonly T[], value: string | null): T | null =>
  value !== null && (values as readonly string[]).includes(value) ? (value as T) : null;

function clean(text: string): string {
  return text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_LENGTH).trim();
}

/**
 * The search box (Postel, ui-spec §2 law 23): whitespace is collapsed and control characters dropped, the text is
 * otherwise sent as typed. A GTIN typed with spaces, hyphens or dots (`7891 2345-67895`) is recognised so the screen
 * can say it is reading it as one; the server folds accents and strips the separators on its side.
 */
export function normalizeSearch(raw: string): { q: string; gtin: string | null } {
  const q = clean(raw);
  const digits = /^[\d\s.-]+$/.test(q) ? q.replace(/\D/g, '') : '';
  return { q, gtin: digits.length >= 3 ? digits : null };
}

/** Links of 0.4.x (`?status=REVIEW_REQUIRED`, `?review=AWAITING`) keep working: read as the tab they meant. */
function legacyView(params: URLSearchParams): Pick<CatalogView, 'tab' | 'sub'> | null {
  const review = params.get('review');
  if (review === 'AWAITING') return { tab: 'review', sub: 'awaiting' };
  if (review === 'IN_REVIEW') return { tab: 'review', sub: 'in_review' };
  if (review === 'APPROVED') return { tab: 'approved', sub: null };
  if (review === 'REJECTED') return { tab: 'rejected', sub: null };
  const status = params.get('status');
  if (status === 'REVIEW_REQUIRED') return { tab: 'review', sub: null };
  if (status === 'PENDING') return { tab: 'not_enriched', sub: null };
  return null;
}

/** Reads the query string of `/catalog`. Never throws; what it does not know is the default. */
export function parseCatalogSearch(search: string | URLSearchParams): CatalogView {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const named = oneOf(CATALOG_TABS, params.get('tab'));
  const legacy = named ? null : legacyView(params);
  const tab = named ?? legacy?.tab ?? DEFAULT_CATALOG_VIEW.tab;
  const subName = named
    ? oneOf(CATALOG_SUBS, params.get('sub'))
    : (legacy?.sub ?? oneOf(CATALOG_SUBS, params.get('sub')));
  return {
    tab,
    sub: tab === 'review' ? subName : null,
    q: clean(params.get('q') ?? ''),
    category: clean(params.get('category') ?? ''),
    sort: oneOf(CATALOG_SORTS, params.get('sort')) ?? DEFAULT_CATALOG_VIEW.sort,
    view: oneOf(CATALOG_VIEWS, params.get('view')) ?? DEFAULT_CATALOG_VIEW.view,
  };
}

/** The query string (no `?`) of a view, defaults left out, in a fixed order. */
export function serializeCatalogView(view: CatalogView): string {
  const params = new URLSearchParams();
  if (view.tab !== DEFAULT_CATALOG_VIEW.tab) params.set('tab', view.tab);
  if (view.tab === 'review' && view.sub) params.set('sub', view.sub);
  if (view.q) params.set('q', view.q);
  if (view.category) params.set('category', view.category);
  if (view.sort !== DEFAULT_CATALOG_VIEW.sort) params.set('sort', view.sort);
  if (view.view !== DEFAULT_CATALOG_VIEW.view) params.set('view', view.view);
  return params.toString();
}

/**
 * Is `query` (a serialized view) already the address? A second push of the same address makes Back land on the view
 * it left (one tab click reaches `goTo` twice, before the router has moved), so such a target is not navigated to.
 */
export function isCurrentAddress(query: string, search: string): boolean {
  return query === search.replace(/^\?/, '');
}

/** `/catalog?…` for a link (the Overview's numbers, a removed chip). */
export function catalogHref(patch: Partial<CatalogView> = {}): string {
  const query = serializeCatalogView({ ...DEFAULT_CATALOG_VIEW, ...patch });
  return query ? `/catalog?${query}` : '/catalog';
}

/** The query string of `GET /api/catalog/products` for a view and a page. */
export function toProductsQuery(view: CatalogView, page: { limit: number; cursor?: string | null }): string {
  const params = new URLSearchParams({ tab: view.tab });
  if (view.tab === 'review' && view.sub) params.set('sub', view.sub);
  if (view.q) params.set('q', view.q);
  if (view.category) params.set('category', view.category);
  params.set('sort', view.sort);
  params.set('view', view.view);
  params.set('limit', String(page.limit));
  if (page.cursor) params.set('cursor', page.cursor);
  return params.toString();
}

/** The body of `POST /api/catalog/select-all`: the filter only, never the order, layout or a cursor. */
export function toSelectAllBody(view: CatalogView): Record<string, string> {
  const body: Record<string, string> = { tab: view.tab };
  if (view.tab === 'review' && view.sub) body.sub = view.sub;
  if (view.q) body.q = view.q;
  if (view.category) body.category = view.category;
  return body;
}

export type FilterKey = 'tab' | 'sub' | 'q' | 'category';

export interface ActiveFilter {
  key: FilterKey;
  value: string;
}

/** What narrows the list (shown as removable chips), not how it is ordered. */
export function activeFilters(view: CatalogView): ActiveFilter[] {
  const filters: ActiveFilter[] = [];
  if (view.tab !== DEFAULT_CATALOG_VIEW.tab) filters.push({ key: 'tab', value: view.tab });
  if (view.tab === 'review' && view.sub) filters.push({ key: 'sub', value: view.sub });
  if (view.q) filters.push({ key: 'q', value: view.q });
  if (view.category) filters.push({ key: 'category', value: view.category });
  return filters;
}

/** The view without one filter; dropping the tab drops its sub-chip too. */
export function withoutFilter(view: CatalogView, key: FilterKey): CatalogView {
  switch (key) {
    case 'tab':
      return { ...view, tab: 'all', sub: null };
    case 'sub':
      return { ...view, sub: null };
    case 'q':
      return { ...view, q: '' };
    case 'category':
      return { ...view, category: '' };
  }
}

/** The catalog view that lists exactly the products in one workflow state (the Overview's numbers link to these). */
export function viewForState(state: string): Pick<CatalogView, 'tab' | 'sub'> | null {
  switch (state) {
    case 'NOT_ENRICHED':
      return { tab: 'not_enriched', sub: null };
    case 'ENRICHING':
      return { tab: 'enriching', sub: null };
    case 'AWAITING_REVIEW':
      return { tab: 'review', sub: 'awaiting' };
    case 'IN_REVIEW':
      return { tab: 'review', sub: 'in_review' };
    case 'REOPENED':
      return { tab: 'review', sub: 'reopened' };
    case 'APPROVED':
      return { tab: 'approved', sub: null };
    case 'PUBLISHED':
      return { tab: 'published', sub: null };
    case 'REJECTED':
      return { tab: 'rejected', sub: null };
    default:
      return null;
  }
}

/**
 * Whether a horizontal scroller still hides content past its right edge (the fade of the phone state tabs). Browsers
 * report fractional scroll positions, so the last pixel counts as the end.
 */
export function hasMoreToTheRight({
  scrollLeft,
  clientWidth,
  scrollWidth,
}: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): boolean {
  return Math.ceil(scrollLeft + clientWidth) < scrollWidth - 1;
}
