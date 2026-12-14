import { useCallback, useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { api } from './api/client';
import { ApiError } from './api-errors';
import { toProductsQuery, toSelectAllBody, serializeCatalogView, type CatalogView } from './catalog-url';
import { dedupedRead } from './shared-reads';
import { WORKFLOW_STATES, parseWorkflow, type Workflow, type WorkflowState } from './workflow';

/**
 * Row of each catalog query in config/lakebase-queries, as the server returns it from Lakebase. Columns read from the
 * enrichment results are null for a product that has not been enriched yet; timestamps arrive as ISO strings. Names and
 * codes that the enrichment job always writes are typed as present.
 */
export interface CatalogQueries {
  catalog_overview: {
    product_count: number;
    enriched_count: number;
    review_count: number;
    pending_count: number;
    /** Products with an enrichment result, the base of both averages. */
    scored_count: number;
    average_quality: number | null;
    average_coverage: number | null;
    last_updated_at: string | null;
  };
  categories: { category_id: string; category: string };
  category_tree: import('./category-tree').CategoryTreeRow;
  attribute_requirement_summary: {
    subcategory_id: string;
    attribute_count: number;
    required_count: number;
    override_count: number;
  };
  issue_codes: { issue_code: string; severity: string | null; product_count: number };
  next_in_queue: { ean: string; display_title: string; remaining: number };
  product_attributes: {
    attribute_code: string;
    attribute_name: string;
    attribute_value: string | null;
    required: boolean | null;
    applicable: boolean | null;
    confidence: number | null;
    evidence_urls_json: string | null;
    observation: string | null;
    candidate_value: string | null;
    normalized_value: string | null;
    mapping_status: string | null;
    source_fact_names_json: string | null;
    rejection_reason: string | null;
    applicability_reason: string | null;
    rejection_code: string | null;
    applicability_code: string | null;
  };
  product_detail: {
    ean: string;
    product_id: string;
    source_title: string;
    source_brand: string | null;
    department: string | null;
    category: string | null;
    subcategory: string | null;
    run_id: string | null;
    generated_title: string | null;
    short_description: string | null;
    meta_description: string | null;
    verified_brand: string | null;
    model: string | null;
    supplier: string | null;
    quality_score: number;
    required_coverage: number;
    status: string;
    result_json: string | null;
    error_count: number;
    warning_count: number;
    created_at: string | null;
    content_language: string | null;
    content_profile: string | null;
  };
  product_facts: {
    fact_name: string;
    fact_value: string | null;
    normalized_value: string | null;
    confidence: number | null;
    evidence_json: string | null;
  };
  product_issues: {
    issue_code: string;
    severity: string | null;
    field: string | null;
    message: string | null;
    params_json: string;
  };
  product_list: {
    ean: string;
    product_id: string;
    display_title: string;
    brand: string;
    category: string | null;
    subcategory: string | null;
    status: string;
    /** Decision recorded in the app (product_review) for the current result; null while no reviewer saved one, or
     * when it was made on an older result (the product was enriched again). */
    review_status: string | null;
    quality_score: number;
    required_coverage: number;
    error_count: number;
    warning_count: number;
    created_at: string | null;
    total_count: number;
  };
}

export type CatalogQueryKey = keyof CatalogQueries;
export type CatalogRows<K extends CatalogQueryKey> = CatalogQueries[K][];

interface QueryState<Rows> {
  data: Rows | null;
  loading: boolean;
  /** English message (fallback); translate `errors.<errorCode>` when the code is set. */
  error: string | null;
  /** Server error code of a failed query (e.g. LAKEBASE_QUERY_FAILED). */
  errorCode: string | null;
}

class QueryError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null) {
    super(message);
    this.code = code;
  }
}

/**
 * Reads one catalog query from Lakebase through the server (`/api/lakebase-query/<key>`). Parameters are strings.
 * With `keepPrevious`, a reload (e.g. a new refresh token) keeps the rows of the previous request while `loading`, so
 * the page keeps what it shows (open tab, forms) instead of falling back to its skeleton.
 */
export function useCatalogQuery<K extends CatalogQueryKey>(
  key: K,
  parameters: Record<string, string>,
  { keepPrevious = false }: { keepPrevious?: boolean } = {}
): QueryState<CatalogRows<K>> {
  const serialized = JSON.stringify(parameters);
  const requestId = `${key}|${serialized}`;
  const [result, setResult] = useState<{
    id: string;
    data: CatalogRows<K> | null;
    error: string | null;
    errorCode: string | null;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const search = new URLSearchParams(JSON.parse(serialized) as Record<string, string>);
    const url = `/api/lakebase-query/${key}?${search.toString()}`;
    // the same query asked twice at once (a double effect, a screen and its read-ahead) is one request
    dedupedRead(url, async () => {
      const response = await fetch(url);
      // A proxy or crash page answers with HTML; report it as a failed query, not a JSON parse error.
      const body = (await response.json().catch(() => ({}))) as {
        rows?: CatalogRows<K>;
        code?: string;
        error?: string;
      };
      if (!response.ok || !body.rows) {
        throw new QueryError(
          body.error ?? 'Could not query the Lakebase tables.',
          body.code ?? 'LAKEBASE_QUERY_FAILED'
        );
      }
      return body.rows;
    })
      .then((rows) => {
        if (!controller.signal.aborted) setResult({ id: requestId, data: rows, error: null, errorCode: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({
          id: requestId,
          data: null,
          error: error instanceof Error ? error.message : String(error),
          // fetch itself failed (offline, connection reset): no server answer to report
          errorCode: error instanceof QueryError ? error.code : error instanceof TypeError ? 'NETWORK_ERROR' : null,
        });
      });
    return () => controller.abort();
  }, [key, requestId, serialized]);

  const current = result?.id === requestId ? result : null;
  return {
    data: current ? current.data : keepPrevious ? (result?.data ?? null) : null,
    loading: !current,
    error: current?.error ?? null,
    errorCode: current?.errorCode ?? null,
  };
}

/* ------------------------------------------------------------------------------------------------------------------
 * The catalog list and Overview API (design BE-5): GET /api/catalog/products, POST /api/catalog/select-all,
 * GET /api/catalog/overview. Every body is read tolerantly (unknown fields ignored, a malformed row skipped, a missing
 * number is zero), so a newer or odder server never blanks the screen. The workflow state is only ever read from the
 * server (ui-spec §2 law 24), never derived here.
 * ---------------------------------------------------------------------------------------------------------------- */

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
/** A count: a finite number from zero up, whole; anything else is zero. */
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
const measure = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** A thumbnail must be a same-origin API path: the server never sends anything else, so anything else is dropped. */
const SAME_ORIGIN_IMAGE = /^\/api\/[^\\\s]*$/;

export interface CatalogImpact {
  score: number;
  metric: string | null;
  signalDate: string | null;
}

export interface CatalogProduct {
  ean: string;
  title: string;
  brand: string;
  category: string | null;
  subcategory: string | null;
  workflow: Workflow | null;
  /** Required attributes filled / required; null while the product has no result. */
  requiredCovered: number | null;
  requiredTotal: number | null;
  requiredCoverage: number | null;
  qualityScore: number | null;
  images: {
    count: number;
    issueCount: number;
    primaryThumbUrl: string | null;
    /** The view of the primary picture (FRONT, BACK, …). The list does not send it yet: the primary one is the front. */
    primaryRole: string;
    /** Its place in the set; the primary picture is the cover. */
    primaryPosition: number;
  };
  /** Absent on a row without a signal (and on every row of a retailer without signals). */
  impact: CatalogImpact | null;
  updatedAt: string | null;
}

/** One row of the list or of "Review first"; null when it has no GTIN (it could not be opened or selected). */
export function parseCatalogProduct(raw: unknown): CatalogProduct | null {
  const body = record(raw);
  const ean = text(body?.ean);
  if (!body || !ean) return null;
  const images = record(body.images);
  const thumb = text(images?.primaryThumbUrl);
  const impact = record(body.impact);
  const score = measure(impact?.score);
  return {
    ean,
    title: text(body.title) ?? ean,
    brand: text(body.brand) ?? '',
    category: text(body.category),
    subcategory: text(body.subcategory),
    workflow: parseWorkflow(body.workflow),
    requiredCovered: measure(body.requiredCovered),
    requiredTotal: measure(body.requiredTotal),
    requiredCoverage: measure(body.requiredCoverage),
    qualityScore: measure(body.qualityScore),
    images: {
      count: count(images?.count),
      issueCount: count(images?.issueCount),
      primaryThumbUrl: thumb && SAME_ORIGIN_IMAGE.test(thumb) ? thumb : null,
      primaryRole: text(images?.primaryRole) ?? 'FRONT',
      primaryPosition: Math.max(1, count(images?.primaryPosition) || 1),
    },
    impact:
      impact && score !== null ? { score, metric: text(impact.metric), signalDate: text(impact.signalDate) } : null,
    updatedAt: text(body.updatedAt),
  };
}

/** A product that has an open run cannot be picked again (the server leaves it out of select-all too). */
export const isBusy = (product: Pick<CatalogProduct, 'workflow'>): boolean => product.workflow?.state === 'ENRICHING';

const products = (raw: unknown): CatalogProduct[] =>
  Array.isArray(raw) ? raw.map(parseCatalogProduct).filter((row): row is CatalogProduct => row !== null) : [];

export interface TabCounts {
  all: number;
  not_enriched: number;
  enriching: number;
  review: number;
  approved: number;
  published: number;
  rejected: number;
}
export interface SubCounts {
  awaiting: number;
  in_review: number;
  reopened: number;
}

export interface CatalogPage {
  rows: CatalogProduct[];
  nextCursor: string | null;
  /** Products of the chosen tab (or sub-chip) for the search. */
  total: number;
  /** Counts of every tab for the same search and category, so the tabs stay honest while the search changes. */
  tabs: TabCounts;
  subs: SubCounts;
  signalsAvailable: boolean;
}

export function parseCatalogPage(raw: unknown): CatalogPage {
  const body = record(raw);
  const facets = record(body?.facets);
  const tabs = record(facets?.tabs);
  const subs = record(facets?.subs);
  return {
    rows: products(body?.rows),
    nextCursor: text(body?.nextCursor),
    total: count(body?.total),
    tabs: {
      all: count(tabs?.all),
      not_enriched: count(tabs?.not_enriched),
      enriching: count(tabs?.enriching),
      review: count(tabs?.review),
      approved: count(tabs?.approved),
      published: count(tabs?.published),
      rejected: count(tabs?.rejected),
    },
    subs: { awaiting: count(subs?.awaiting), in_review: count(subs?.in_review), reopened: count(subs?.reopened) },
    signalsAvailable: record(body?.signals)?.available === true,
  };
}

export interface CatalogOverview {
  total: number;
  states: Record<WorkflowState, number>;
  queue: { total: number; nextEan: string | null };
  /** The top five to look at first: by impact with signals, oldest first without. */
  reviewFirst: CatalogProduct[];
  /** Failures grouped by code (the products keep their previous state; this is the `Exception` flag). */
  exceptions: { code: string; count: number }[];
  /** Current coverage of the required attributes by category (no before/after in 1.0). */
  coverage: { category: string; products: number; enriched: number; averageCoverage: number | null }[];
  updatedAt: string | null;
  signalsAvailable: boolean;
}

export function parseCatalogOverview(raw: unknown): CatalogOverview {
  const body = record(raw);
  const states = record(body?.states);
  const queue = record(body?.queue);
  return {
    total: count(body?.total),
    states: Object.fromEntries(WORKFLOW_STATES.map((state) => [state, count(states?.[state])])) as Record<
      WorkflowState,
      number
    >,
    queue: { total: count(queue?.total), nextEan: text(queue?.nextEan) },
    reviewFirst: products(body?.reviewFirst),
    exceptions: (Array.isArray(body?.exceptions) ? body.exceptions : []).flatMap((entry: unknown) => {
      const item = record(entry);
      const code = text(item?.code);
      return item && code ? [{ code, count: count(item.count) }] : [];
    }),
    coverage: (Array.isArray(body?.coverage) ? body.coverage : []).flatMap((entry: unknown) => {
      const item = record(entry);
      if (!item || typeof item.category !== 'string') return [];
      return [
        {
          category: item.category,
          products: count(item.products),
          enriched: count(item.enriched),
          averageCoverage: measure(item.averageCoverage),
        },
      ];
    }),
    updatedAt: text(body?.updatedAt),
    signalsAvailable: record(body?.signals)?.available === true,
  };
}

/** "Review first" needs the optional impact signals; without them the card falls back to oldest first (ui-spec §4.2). */
export const reviewFirstMode = (overview: Pick<CatalogOverview, 'signalsAvailable'>): 'impact' | 'oldest' =>
  overview.signalsAvailable ? 'impact' : 'oldest';

export interface SelectAllResult {
  /** The GTINs, capped, without the products that already have an open run. */
  eans: string[];
  matching: number;
  /** Matching products left out because a run is open for them. */
  openCount: number;
  cap: number;
  /** More products matched than the cap allows. */
  capped: boolean;
}

export function parseSelectAll(raw: unknown): SelectAllResult {
  const body = record(raw);
  return {
    eans: (Array.isArray(body?.eans) ? body.eans : []).filter(
      (ean): ean is string => typeof ean === 'string' && ean.trim() !== ''
    ),
    matching: count(body?.matching),
    openCount: count(body?.openCount),
    cap: count(body?.cap),
    capped: body?.capped === true,
  };
}

/** True when the newest result is older than `hours` (the amber "data from" note); no date is not stale. */
export function isStale(updatedAt: string | null, now: number, hours = 2): boolean {
  if (!updatedAt) return false;
  const time = Date.parse(updatedAt);
  return Number.isFinite(time) && now - time > hours * 3_600_000;
}

/** Segments of the flow bar in lifecycle order; states with no product have none. Shares add up to one. */
export function flowSegments(
  states: Record<WorkflowState, number>
): { state: WorkflowState; count: number; share: number }[] {
  const total = WORKFLOW_STATES.reduce((sum, state) => sum + states[state], 0);
  if (total === 0) return [];
  return WORKFLOW_STATES.filter((state) => states[state] > 0).map((state) => ({
    state,
    count: states[state],
    share: states[state] / total,
  }));
}

/* ---- selection: GTINs kept across loads, never above the cap of one enrichment request ---- */

export const toggleEan = (selected: string[], ean: string, max: number): string[] =>
  selected.includes(ean)
    ? selected.filter((item) => item !== ean)
    : selected.length >= max
      ? selected
      : [...selected, ean];

export const selectEans = (selected: string[], eans: string[], max: number): string[] =>
  [...new Set([...selected, ...eans])].slice(0, max);

export const deselectEans = (selected: string[], eans: string[]): string[] => {
  const drop = new Set(eans);
  return selected.filter((ean) => !drop.has(ean));
};

/**
 * Lets only the newest of several overlapping requests apply its answer. `next()` starts one and returns its token;
 * `invalidate()` (the filter changed, the user picked by hand, the page went away) makes the one in flight stale, so a
 * late response cannot overwrite what the screen shows now.
 */
export function createRequestGuard() {
  let latest = 0;
  return {
    next: () => ++latest,
    isCurrent: (token: number) => token === latest,
    invalidate: () => {
      latest += 1;
    },
  };
}

/* ---- hooks ---- */

/** How many products one request loads; the next ones come with "Show more" (keyset cursor). */
export const CATALOG_PAGE_SIZE = 50;

const PageSchema = z.unknown().transform(parseCatalogPage);
const OverviewSchema = z.unknown().transform(parseCatalogOverview);
const SelectAllSchema = z.unknown().transform(parseSelectAll);

export interface RequestFailure {
  message: string;
  /** The server's code (`errors:<CODE>` is the translated text already in `message`). */
  code: string | null;
}

function failure(error: unknown): RequestFailure {
  if (error instanceof ApiError) return { message: error.message, code: error.code };
  return { message: error instanceof Error ? error.message : String(error), code: null };
}

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

export interface CatalogProducts extends Omit<CatalogPage, 'rows'> {
  rows: CatalogProduct[];
  /** No answer yet for the current view; `rows` still hold the previous view's (dimmed on screen) when there are any. */
  loading: boolean;
  loadingMore: boolean;
  error: RequestFailure | null;
  loadMore: () => void;
}

const EMPTY_PAGE: CatalogPage = parseCatalogPage(null);

/**
 * The products of a view: the first page when the view (or `refreshToken`) changes, more with `loadMore`. A view change
 * keeps the rows on screen until the new ones arrive (Doherty: no blank flash), a failure keeps nothing of the old view.
 */
export function useCatalogProducts(view: CatalogView, refreshToken: number): CatalogProducts {
  const key = `${serializeCatalogView(view)}|${refreshToken}`;
  const [state, setState] = useState<{
    key: string | null;
    page: CatalogPage;
    error: RequestFailure | null;
    more: boolean;
  }>({ key: null, page: EMPTY_PAGE, error: null, more: false });

  useEffect(() => {
    const controller = new AbortController();
    api
      .request(`/api/catalog/products?${toProductsQuery(view, { limit: CATALOG_PAGE_SIZE })}`, PageSchema, {
        signal: controller.signal,
        fallbackKey: 'errors:CATALOG_LOAD_FAILED',
      })
      .then((page) => setState({ key, page, error: null, more: false }))
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbort(error)) return;
        setState((current) => ({
          key,
          page: { ...EMPTY_PAGE, tabs: current.page.tabs, subs: current.page.subs },
          error: failure(error),
          more: false,
        }));
      });
    return () => controller.abort();
    // `key` stands for the view and the token
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [loadingMore, setLoadingMore] = useState(false);
  const cursor = state.key === key ? state.page.nextCursor : null;
  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    api
      .request(`/api/catalog/products?${toProductsQuery(view, { limit: CATALOG_PAGE_SIZE, cursor })}`, PageSchema, {
        fallbackKey: 'errors:CATALOG_LOAD_FAILED',
      })
      .then((next) =>
        setState((current) => {
          if (current.key !== key) return current;
          const known = new Set(current.page.rows.map((row) => row.ean));
          return {
            ...current,
            page: { ...next, rows: [...current.page.rows, ...next.rows.filter((row) => !known.has(row.ean))] },
            more: true,
          };
        })
      )
      .catch((error: unknown) =>
        setState((current) => (current.key === key ? { ...current, error: failure(error) } : current))
      )
      .finally(() => setLoadingMore(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, key, loadingMore]);

  const current = state.key === key;
  return {
    ...state.page,
    loading: !current,
    loadingMore,
    error: current ? state.error : null,
    loadMore,
  };
}

/** Everything a request for one resource gives a screen. */
export interface Loaded<T> {
  data: T | null;
  loading: boolean;
  error: RequestFailure | null;
}

function useRead<T>(url: string, schema: z.ZodType<T>, refreshToken: number, fallbackKey: string): Loaded<T> {
  const key = `${url}|${refreshToken}`;
  const [result, setResult] = useState<{ key: string; data: T | null; error: RequestFailure | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api
      .request(url, schema, { signal: controller.signal, fallbackKey })
      .then((data) => setResult({ key, data, error: null }))
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbort(error)) return;
        setResult({ key, data: null, error: failure(error) });
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = result?.key === key ? result : null;
  // a reload keeps the numbers on screen until the new ones arrive
  return { data: current ? current.data : (result?.data ?? null), loading: !current, error: current?.error ?? null };
}

export const useCatalogOverview = (refreshToken: number) =>
  useRead('/api/catalog/overview', OverviewSchema, refreshToken, 'errors:CATALOG_LOAD_FAILED');

const ResumeSchema = z.unknown().transform((raw) => {
  const body = record(raw);
  const resume = record(body?.resume);
  const ean = text(resume?.ean);
  return {
    total: count(body?.total),
    resume:
      resume && ean
        ? { ean, title: text(resume.title), position: count(resume.position), total: count(resume.total) }
        : null,
  };
});

/** Where to resume in the signed-in reviewer's queue (`GET /api/review/queue/summary`, not part of the overview). */
export const useQueueSummary = (refreshToken: number) =>
  useRead('/api/review/queue/summary', ResumeSchema, refreshToken, 'errors:CATALOG_LOAD_FAILED');

/** The GTINs of everything a filter matches, capped by the server at the enrichment limit. */
export function selectAllMatching(view: CatalogView, signal?: AbortSignal): Promise<SelectAllResult> {
  return api.request('/api/catalog/select-all', SelectAllSchema, {
    method: 'POST',
    body: toSelectAllBody(view),
    signal,
    fallbackKey: 'errors:CATALOG_LOAD_FAILED',
  });
}

/** Memo helper for screens: the same view object while its URL form is unchanged. */
export function useStableView(view: CatalogView): CatalogView {
  const key = serializeCatalogView(view);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => view, [key]);
}
