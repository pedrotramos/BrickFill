import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Application, Request, Response } from 'express';
import { readAppSchema } from '../app-config';
import { requireCapability } from '../authz';
import { readEnrichmentConfig } from '../enrichment-job';
import {
  compileBeforeFirstRun,
  compileLakebaseQuery,
  readLakebaseSchema,
  readResultsSchema,
  type LakebaseQuery,
  type LakebaseSchemas,
} from '../lakebase-queries';
import type { Queryable } from '../lakebase-lock';
import { loadWorkflow, probeWorkflowTables, renderWorkflow, WORKFLOW_STATES, type WorkflowTables } from '../workflow';
import { runLakebaseQuery, sendCatalogError, type CatalogErrorCode } from './lakebase-query-routes';

/**
 * The catalog list API (design BE-5, ui-spec 8), read-only:
 * - GET /api/catalog/products?tab&sub&q&category&sort&limit&cursor&view: a page of products (keyset-paged), the tab
 *   counts of the same search and the total of the chosen tab.
 * - POST /api/catalog/select-all {tab, sub, q, category}: the GTINs of a filter, capped at ENRICHMENT_MAX_PRODUCTS.
 * - GET /api/catalog/overview: the numbers of the Overview and the products to review first.
 * Every route needs `catalog.read`. The workflow state is never derived here: the queries embed the one fragment.
 */

interface AppKitWithLakebase {
  lakebase: Queryable;
  server: { extend(fn: (app: Application) => void): void };
}

export interface CatalogListOptions {
  env?: NodeJS.ProcessEnv;
  /** How long to wait before looking again for a table that did not exist (default 30 s). Tests use 0. */
  probeRetryMs?: number;
  now?: () => number;
}

/* ---- the request: tab, sub, search, category, sort, paging ---- */

const TAB_STATES = {
  all: [],
  not_enriched: ['NOT_ENRICHED'],
  enriching: ['ENRICHING'],
  review: ['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED'],
  approved: ['APPROVED'],
  published: ['PUBLISHED'],
  rejected: ['REJECTED'],
} as const;
export type CatalogTab = keyof typeof TAB_STATES;
const SUB_STATES = { awaiting: 'AWAITING_REVIEW', in_review: 'IN_REVIEW', reopened: 'REOPENED' } as const;
export type CatalogSub = keyof typeof SUB_STATES;
export const CATALOG_SORTS = ['title', 'updated', 'coverage', 'quality_asc', 'quality_desc', 'impact'] as const;
export type CatalogSort = (typeof CATALOG_SORTS)[number];
const VIEWS = ['list', 'gallery'] as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_TEXT = 200;
const MAX_WORDS = 8;
const MAX_CURSOR = 1000;
const MAX_KEY_TEXT = 500;
const REVIEW_FIRST = 5;

type Keys = [number, number, string, string];
export interface CatalogCursor {
  keys: Keys;
}

export interface CatalogQuery {
  tab: CatalogTab;
  sub: CatalogSub | null;
  /** The search as typed, trimmed. */
  q: string;
  /** The words of the search: lower case, accents folded, LIKE wildcards escaped. */
  tokens: string[];
  /** The digits of a search that reads as a GTIN (typed with spaces, dashes or dots), else ''. */
  digits: string;
  category: string;
  sort: CatalogSort;
  limit: number;
  view: (typeof VIEWS)[number];
  cursor: CatalogCursor | null;
  /** The workflow states of the tab and sub-chip; empty = every state. */
  states: string[];
}

export type ParsedCatalogQuery =
  | { ok: true; query: CatalogQuery }
  | { ok: false; code: 'INVALID_PAGING' | 'INVALID_CATALOG_QUERY'; error: string };

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f]/;
// The letters the queries fold (catalog_base.sql, translate): both sides must fold the same ones.
const ACCENTED = 'áàâãäåçéèêëíìîïñóòôõöúùûüýÿ';
const PLAIN = 'aaaaaaceeeeiiiinooooouuuuyy';
const fold = (text: string) =>
  [...text.toLowerCase()].map((char) => (ACCENTED.includes(char) ? PLAIN[ACCENTED.indexOf(char)]! : char)).join('');
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

const refuse = (code: 'INVALID_PAGING' | 'INVALID_CATALOG_QUERY', error: string): ParsedCatalogQuery => ({
  ok: false,
  code,
  error,
});

export function encodeCatalogCursor(sort: string, keys: Keys): string {
  return Buffer.from(JSON.stringify({ s: sort, k: keys })).toString('base64url');
}

/**
 * The keys a cursor carries, or null when it is not one this server made for this sort. Only the shape is checked: a
 * cursor is a position in a list the caller may already read (`catalog.read`), not a credential, so a hand-made one
 * can only choose where a page starts. It is deliberately not signed (a signature would break cursors across restarts
 * and instances); the keys reach SQL as parameters, never as text.
 */
export function decodeCatalogCursor(cursor: string, sort: string): CatalogCursor | null {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { s, k } = value as { s?: unknown; k?: unknown };
  if (s !== sort || !Array.isArray(k) || k.length !== 4) return null;
  const [k1, k2, k3, k4] = k as unknown[];
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  const text = (t: unknown): t is string => typeof t === 'string' && t.length <= MAX_KEY_TEXT && !t.includes('\u0000');
  if (!finite(k1) || !finite(k2) || !text(k3) || !text(k4)) return null;
  return { keys: [k1, k2, k3, k4] };
}

function oneString(input: Record<string, unknown>, name: string, fallback: string): string | undefined {
  const value = input[name];
  if (value === undefined) return fallback;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads the query string (or the filter of select-all). Refuses what it does not know, with the error the client
 * shows: INVALID_PAGING for the page size and the cursor, INVALID_CATALOG_QUERY for the rest. Nothing reaches SQL
 * unchecked, and what does is a parameter, never text of the statement.
 */
export function parseCatalogQuery(input: Record<string, unknown>): ParsedCatalogQuery {
  const bad = (name: string) => refuse('INVALID_CATALOG_QUERY', `Invalid ${name}.`);
  const tab = oneString(input, 'tab', 'all');
  if (tab === undefined || !(tab in TAB_STATES)) return bad('tab');
  const subText = input.sub;
  let sub: CatalogSub | null = null;
  if (subText !== undefined) {
    if (typeof subText !== 'string' || !(subText in SUB_STATES) || tab !== 'review') return bad('sub');
    sub = subText as CatalogSub;
  }
  const rawQ = oneString(input, 'q', '');
  if (rawQ === undefined || CONTROL.test(rawQ) || rawQ.trim().length > MAX_TEXT) return bad('q');
  const category = oneString(input, 'category', '');
  if (category === undefined || CONTROL.test(category) || category.length > MAX_TEXT) return bad('category');
  const sort = oneString(input, 'sort', 'title');
  if (sort === undefined || !(CATALOG_SORTS as readonly string[]).includes(sort)) return bad('sort');
  const view = oneString(input, 'view', 'list');
  if (view === undefined || !(VIEWS as readonly string[]).includes(view)) return bad('view');

  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'string' || !/^\d{1,3}$/.test(input.limit))
      return refuse('INVALID_PAGING', 'Invalid limit.');
    limit = Number(input.limit);
    if (limit < 1 || limit > MAX_LIMIT) return refuse('INVALID_PAGING', 'Invalid limit.');
  }
  let cursor: CatalogCursor | null = null;
  if (input.cursor !== undefined) {
    cursor = typeof input.cursor === 'string' ? decodeCatalogCursor(input.cursor, sort) : null;
    if (!cursor) return refuse('INVALID_PAGING', 'Invalid cursor.');
  }

  const q = rawQ.trim();
  const words = fold(q).split(/\s+/).filter(Boolean);
  // never drop the tail of a search silently: the list would then show products that do not match what was typed
  if (words.length > MAX_WORDS) return refuse('INVALID_CATALOG_QUERY', `Search at most ${MAX_WORDS} words.`);
  const digitsOnly = /^[\d\s.-]+$/.test(q) ? q.replace(/\D/g, '') : '';
  return {
    ok: true,
    query: {
      tab: tab as CatalogTab,
      sub,
      q,
      tokens: words.map(escapeLike),
      digits: digitsOnly.length >= 3 ? digitsOnly : '',
      category,
      sort: sort as CatalogSort,
      limit,
      view: view as (typeof VIEWS)[number],
      cursor,
      states: sub ? [SUB_STATES[sub]] : [...TAB_STATES[tab as CatalogTab]],
    },
  };
}

/* ---- the queries: compiled against the tables that exist ---- */

/** The tables the catalog reads that later changes create: the workflow fragment's two, the impact signals, the images. */
interface CatalogTables extends WorkflowTables {
  signal: boolean;
  image: boolean;
}
const NO_LATER_TABLES: CatalogTables = { workItem: false, publication: false, signal: false, image: false };
const QUERY_FILES = {
  list: 'catalog_list',
  facets: 'catalog_facets',
  selectAll: 'catalog_select_all',
  overview: 'overview',
  reviewFirst: 'review_first',
} as const;
type QueryName = keyof typeof QUERY_FILES;
type CatalogQueries = Record<QueryName, LakebaseQuery>;

const FRAGMENTS = ['catalog_base', 'catalog_filters', 'catalog_keys', 'catalog_rows'] as const;

/** Comment lines out, except the `-- @param` declarations the compiler reads. */
const withoutComments = (text: string) => text.replace(/^--(?!\s*@param).*\n/gm, '').trim();

/**
 * Compiles the catalog queries: the shared fragments and the workflow fragment embedded, and the impact-signal and image
 * tables replaced by empty stand-ins until they exist (like the workflow fragment does for runs and publication).
 */
export function loadCatalogQueries(directory: string, schemas: LakebaseSchemas, tables: CatalogTables): CatalogQueries {
  const read = (name: string) => readFileSync(join(directory, name), 'utf8');
  const files = readdirSync(directory);
  const productsBase = withoutComments(read('_products_base.sql'));
  const standIns = new Map(
    files
      .filter((name) => /^_pending_\w+\.sql$/.test(name))
      .map((name) => [name.slice('_pending_'.length, -'.sql'.length), withoutComments(read(name))])
  );
  const workflow = renderWorkflow(loadWorkflow(directory), tables);
  const fragments = Object.fromEntries(FRAGMENTS.map((name) => [name, withoutComments(read(`_${name}.sql`))]));
  const missing = [
    ...(tables.signal ? [] : (['product_signal'] as const)),
    ...(tables.image ? [] : (['product_image'] as const)),
  ];

  const compile = (file: string): LakebaseQuery => {
    let template = withoutComments(read(`${file}.sql`));
    // the fragments first (the base embeds the workflow), then the workflow, then the stand-ins of the missing tables
    for (const name of FRAGMENTS) {
      template = template.replace(new RegExp(`\\{\\{${name}\\}\\}`, 'g'), () => fragments[name]!);
    }
    template = template.replace(/\{\{workflow\}\}/g, () => workflow);
    for (const table of missing) {
      template = template.replace(
        new RegExp(`\\{\\{results\\}\\}\\.${table}\\b`, 'g'),
        () => `(${standIns.get(table)})`
      );
    }
    return {
      ...compileLakebaseQuery(template, schemas, productsBase),
      beforeFirstRun: compileBeforeFirstRun(template, schemas, productsBase, standIns),
    };
  };
  return Object.fromEntries(
    (Object.keys(QUERY_FILES) as QueryName[]).map((name) => [name, compile(QUERY_FILES[name])])
  ) as unknown as CatalogQueries;
}

/**
 * The compiled queries and the tables they were compiled for. A table that did not exist is looked for again after
 * `retryMs`, never once all four exist; concurrent callers share one probe, and a failed probe is not remembered.
 */
function createCatalogQueryProvider(options: {
  load: (tables: CatalogTables) => CatalogQueries;
  probe: () => Promise<CatalogTables>;
  now: () => number;
  retryMs: number;
}): () => Promise<CatalogQueries> {
  const { load, probe, now, retryMs } = options;
  let tables = NO_LATER_TABLES;
  let queries = load(tables);
  let probedAt: number | undefined;
  let inFlight: Promise<CatalogQueries> | undefined;
  const complete = () => tables.workItem && tables.publication && tables.signal && tables.image;

  async function refresh(): Promise<CatalogQueries> {
    try {
      const found = await probe();
      if (JSON.stringify(found) !== JSON.stringify(tables)) {
        tables = found;
        queries = load(tables);
      }
      probedAt = now();
    } catch (error) {
      console.error('Probing the catalog tables failed; keeping the stand-ins', (error as Error).message);
    } finally {
      inFlight = undefined;
    }
    return queries;
  }

  return () => {
    if (complete()) return Promise.resolve(queries);
    if (inFlight) return inFlight;
    if (probedAt !== undefined && now() - probedAt < retryMs) return Promise.resolve(queries);
    inFlight = refresh();
    return inFlight;
  };
}

/* ---- rows to the DTO ---- */

type Row = Record<string, unknown>;

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** One product of the list, as ui-spec 8 describes it. Never-measured numbers are null, an absent signal has no `impact`. */
export function productDto(row: Row) {
  const ean = String(row.ean);
  const imageId = textOrNull(row.primary_image_id);
  return {
    ean,
    productId: textOrNull(row.product_id),
    title: String(row.display_title ?? ''),
    brand: String(row.brand ?? ''),
    category: textOrNull(row.category),
    subcategory: textOrNull(row.subcategory),
    workflow: {
      state: String(row.workflow_state),
      since: iso(row.state_since),
      ...(row.reason_code
        ? { reason: { code: String(row.reason_code), params: (row.reason_params ?? {}) as Record<string, unknown> } }
        : {}),
      publishedRunId: textOrNull(row.published_run_id),
      flags: {
        previouslyEnriched: row.previously_enriched === true,
        ...(row.exception_code ? { exception: { code: String(row.exception_code) } } : {}),
        imagesToCheck: row.images_to_check === true,
        staleSource: row.stale_source === true,
      },
      blockers: Array.isArray(row.blockers) ? row.blockers : [],
    },
    requiredCovered: numOrNull(row.filled_required_count),
    requiredTotal: numOrNull(row.required_count),
    requiredCoverage: numOrNull(row.required_coverage),
    qualityScore: numOrNull(row.quality_score),
    images: {
      count: num(row.image_count),
      issueCount: num(row.image_issue_count),
      primaryThumbUrl: imageId
        ? `/api/products/${encodeURIComponent(ean)}/images/${encodeURIComponent(imageId)}/file/thumb`
        : null,
    },
    ...(row.impact_pct === null || row.impact_pct === undefined
      ? {}
      : {
          impact: {
            score: Number(row.impact_pct),
            metric: textOrNull(row.impact_metric),
            signalDate: textOrNull(row.signal_date),
          },
        }),
    updatedAt: iso(row.updated_at),
  };
}

const STATE_COLUMNS: Record<(typeof WORKFLOW_STATES)[number], string> = {
  NOT_ENRICHED: 'not_enriched',
  ENRICHING: 'enriching',
  AWAITING_REVIEW: 'awaiting_review',
  IN_REVIEW: 'in_review',
  APPROVED: 'approved',
  PUBLISHED: 'published',
  REOPENED: 'reopened',
  REJECTED: 'rejected',
};

function facetsDto(row: Row | undefined) {
  const states = Object.fromEntries(
    WORKFLOW_STATES.map((state) => [state, num(row?.[STATE_COLUMNS[state]])])
  ) as Record<(typeof WORKFLOW_STATES)[number], number>;
  const review = states.AWAITING_REVIEW + states.IN_REVIEW + states.REOPENED;
  return {
    signalsAvailable: row?.signals_available === true,
    facets: {
      tabs: {
        all: WORKFLOW_STATES.reduce((sum, state) => sum + states[state], 0),
        not_enriched: states.NOT_ENRICHED,
        enriching: states.ENRICHING,
        review,
        approved: states.APPROVED,
        published: states.PUBLISHED,
        rejected: states.REJECTED,
      },
      subs: { awaiting: states.AWAITING_REVIEW, in_review: states.IN_REVIEW, reopened: states.REOPENED },
      states,
    },
  };
}

/** The values of a compiled query, in the order of its parameters. */
function bind(query: LakebaseQuery, values: Record<string, unknown>): unknown[] {
  return query.parameters.map((name) => {
    if (!(name in values)) throw new Error(`No value for the catalog query parameter ${name}`);
    return values[name];
  });
}

const filterValues = (q: CatalogQuery) => ({
  q_tokens: q.tokens,
  q_digits: q.digits,
  category: q.category,
  states: q.states,
});

/* ---- routes ---- */

export function setupCatalogListRoutes(appkit: AppKitWithLakebase, options: CatalogListOptions = {}): void {
  const env = options.env ?? process.env;
  const db = appkit.lakebase;
  const schemas: LakebaseSchemas = {
    serving: readLakebaseSchema(env),
    results: readResultsSchema(env),
    app: readAppSchema(env).sql,
  };
  const directory = join(process.cwd(), 'config', 'lakebase-queries');
  const exists = async (table: string) =>
    (await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table])).rows[0]?.exists === true;
  const queriesNow = createCatalogQueryProvider({
    load: (tables) => loadCatalogQueries(directory, schemas, tables),
    probe: async () => ({
      ...(await probeWorkflowTables(db, { app: schemas.app, results: schemas.results })),
      signal: await exists(`${schemas.results}.product_signal`),
      image: await exists(`${schemas.results}.product_image`),
    }),
    now: options.now ?? Date.now,
    retryMs: options.probeRetryMs ?? 30_000,
  });
  const run = (query: LakebaseQuery, values: Record<string, unknown>) =>
    runLakebaseQuery(db as never, query, bind(query, values));

  const mayRead = requireCapability('catalog.read');
  const failed = (res: Response, what: string, error: unknown) => {
    console.error(`[catalog] ${what} failed`, (error as Error).message);
    sendCatalogError(res, 500, 'CATALOG_LOAD_FAILED');
  };
  const refused = (res: Response, parsed: Extract<ParsedCatalogQuery, { ok: false }>) =>
    sendCatalogError(res, 400, parsed.code as CatalogErrorCode, parsed.error);

  appkit.server.extend((app) => {
    app.get('/api/catalog/products', mayRead, async (req: Request, res: Response) => {
      const parsed = parseCatalogQuery(req.query as Record<string, unknown>);
      if (!parsed.ok) return refused(res, parsed);
      const q = parsed.query;
      try {
        const queries = await queriesNow();
        const filters = filterValues(q);
        const listValues = {
          ...filters,
          sort: q.sort,
          cursor_set: q.cursor !== null,
          c1: q.cursor?.keys[0] ?? null,
          c2: q.cursor?.keys[1] ?? null,
          c3: q.cursor?.keys[2] ?? null,
          c4: q.cursor?.keys[3] ?? null,
          page_limit: q.limit + 1,
        };
        const facetsPromise = run(queries.facets, filters);
        if (q.sort === 'impact') {
          // ordering by impact needs signal rows: refuse before the list is read
          const early = facetsDto((await facetsPromise)[0]);
          if (!early.signalsAvailable) return sendCatalogError(res, 400, 'SIGNALS_UNAVAILABLE');
        }
        const listPromise = run(queries.list, listValues);
        const [facetRows, listRows] = await Promise.all([facetsPromise, listPromise]);
        const { facets, signalsAvailable } = facetsDto(facetRows[0]);
        const page = listRows.slice(0, q.limit);
        const last = page[page.length - 1];
        const more = listRows.length > q.limit && last !== undefined;
        const total = q.sub ? facets.subs[q.sub] : facets.tabs[q.tab];
        res.json({
          rows: page.map(productDto),
          nextCursor: more
            ? encodeCatalogCursor(q.sort, [num(last.k1), num(last.k2), String(last.k3 ?? ''), String(last.k4 ?? '')])
            : null,
          total,
          facets,
          signals: { available: signalsAvailable },
          view: q.view,
        });
      } catch (error) {
        failed(res, 'list', error);
      }
    });

    app.post('/api/catalog/select-all', mayRead, async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return sendCatalogError(res, 400, 'INVALID_CATALOG_QUERY');
      }
      const { tab, sub, q: search, category } = body as Record<string, unknown>;
      const picked: Record<string, unknown> = {};
      for (const [name, value] of Object.entries({ tab, sub, q: search, category })) {
        if (value !== undefined) picked[name] = value;
      }
      const parsed = parseCatalogQuery(picked);
      if (!parsed.ok) return refused(res, parsed);
      const cap = readEnrichmentConfig(env).maxProducts;
      try {
        const queries = await queriesNow();
        const [row] = await run(queries.selectAll, { ...filterValues(parsed.query), select_cap: cap });
        const matching = num(row?.matching);
        const openCount = num(row?.open_count);
        const found = Array.isArray(row?.eans) ? (row.eans as unknown[]).map(String) : [];
        res.json({
          eans: found.slice(0, cap),
          matching,
          openCount,
          cap,
          capped: matching - openCount > cap,
        });
      } catch (error) {
        failed(res, 'select-all', error);
      }
    });

    app.get('/api/catalog/overview', mayRead, async (_req: Request, res: Response) => {
      try {
        const queries = await queriesNow();
        const [row] = await run(queries.overview, {});
        const signals = row?.signals_available === true;
        const first = await run(queries.reviewFirst, {
          sort: signals ? 'impact' : 'oldest',
          page_limit: REVIEW_FIRST,
        });
        const states = {
          NOT_ENRICHED: num(row?.not_enriched_count),
          ENRICHING: num(row?.enriching_count),
          AWAITING_REVIEW: num(row?.awaiting_review_count),
          IN_REVIEW: num(row?.in_review_count),
          APPROVED: num(row?.approved_count),
          PUBLISHED: num(row?.published_count),
          REOPENED: num(row?.reopened_count),
          REJECTED: num(row?.rejected_count),
        };
        res.json({
          total: num(row?.product_count),
          states,
          flags: {
            previouslyEnriched: num(row?.previously_enriched_count),
            exception: num(row?.exception_count),
            imagesToCheck: num(row?.images_to_check_count),
            staleSource: num(row?.stale_source_count),
          },
          queue: {
            total: states.AWAITING_REVIEW + states.IN_REVIEW + states.REOPENED,
            nextEan: first[0] ? String(first[0].ean) : null,
          },
          reviewFirst: first.map(productDto),
          exceptions: Array.isArray(row?.exceptions) ? row.exceptions : [],
          coverage: Array.isArray(row?.coverage) ? row.coverage : [],
          updatedAt: iso(row?.last_updated_at),
          signals: { available: signals },
        });
      } catch (error) {
        failed(res, 'overview', error);
      }
    });
  });
}
