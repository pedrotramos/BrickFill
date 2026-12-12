import { join } from 'node:path';
import type { Application, Response } from 'express';
import { z } from 'zod';
import { type LakebaseQuery, loadLakebaseQueries, readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { readAppSchema } from '../app-config';
import { sendError } from '../http-errors';
import { probeWorkflowTables, type WorkflowTables } from '../workflow';

interface AppKitWithLakebase {
  lakebase: {
    query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

const UNDEFINED_TABLE = '42P01';

/**
 * The queries the old screens read through `/api/lakebase-query/:key` (Overview, Catalog, Product and the editors).
 * Only these are served there: the catalog list API (catalog-list-routes.ts) has its own routes and its own queries,
 * which this endpoint never answers. FE-2 and FE-4 retire the old keys one by one; a test pins every key the client
 * uses today to this list.
 */
export const LEGACY_QUERY_KEYS = [
  'attribute_requirement_summary',
  'attribute_requirements',
  'catalog_overview',
  'categories',
  'category_tree',
  'issue_codes',
  'next_in_queue',
  'product_attributes',
  'product_detail',
  'product_facts',
  'product_issues',
  'product_list',
  'settings_scopes',
] as const;

/** Error codes of the catalog API; they reach the client as `{ code, error }`, like those of http-errors. */
export const CATALOG_ERRORS = {
  INVALID_PAGING: 'Invalid page size, offset or cursor.',
  INVALID_CATALOG_QUERY: 'Invalid catalog filter.',
  SIGNALS_UNAVAILABLE: 'This catalog has no impact signals yet, so it cannot be ordered by impact.',
  CATALOG_LOAD_FAILED: 'Could not load the catalog.',
} as const;
export type CatalogErrorCode = keyof typeof CATALOG_ERRORS;

export function sendCatalogError(
  res: Response,
  status: number,
  code: CatalogErrorCode,
  error: string = CATALOG_ERRORS[code]
) {
  res.status(status).json({ code, error });
}

const MAX_PAGE_SIZE = 500;
const MAX_PAGE_OFFSET = 10_000_000;

/** The paging parameters of the old list: whole numbers in range, as digits only (no sign, point, exponent or hex). */
const Paging = {
  page_size: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_PAGE_SIZE)),
  page_offset: z
    .string()
    .regex(/^\d{1,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(MAX_PAGE_OFFSET)),
};
const WORKFLOW_PROBE_MS = 30_000;

/**
 * Runs a catalog query. Until the first enrichment run creates the results schema, the queries that read it fall back
 * to {@link LakebaseQuery.beforeFirstRun}, so a fresh install already lists the synced catalog. A missing synced table
 * still fails, because the fallback reads it too.
 */
export async function runLakebaseQuery(
  lakebase: AppKitWithLakebase['lakebase'],
  query: LakebaseQuery,
  values: unknown[]
): Promise<Record<string, unknown>[]> {
  try {
    return (await lakebase.query(query.text, values)).rows;
  } catch (error) {
    const fallback = query.beforeFirstRun;
    if ((error as { code?: unknown }).code !== UNDEFINED_TABLE || fallback === undefined) throw error;
    if (fallback === null) return [];
    const byName = new Map(query.parameters.map((name, index) => [name, values[index]]));
    return (
      await lakebase.query(
        fallback.text,
        fallback.parameters.map((name) => byName.get(name))
      )
    ).rows;
  }
}

type CompiledQueries = Map<string, LakebaseQuery>;

/**
 * The catalog queries, compiled against the workflow tables that exist. The fragment reads two tables that later
 * changes create (runs, publication): until both exist the queries read empty stand-ins, and they are compiled again
 * as soon as a probe finds more. Concurrent callers share one probe and all see its outcome, so no request runs the
 * stand-ins while the probe is pending. The next probe waits `retryMs` after one that found a table missing, and
 * never happens once both exist; a failed probe is not remembered, so the next request probes again.
 */
export function createQueryProvider(options: {
  load: (tables: WorkflowTables) => CompiledQueries;
  probe: () => Promise<WorkflowTables>;
  now?: () => number;
  retryMs?: number;
}): () => Promise<CompiledQueries> {
  const { load, probe, now = Date.now, retryMs = WORKFLOW_PROBE_MS } = options;
  let tables: WorkflowTables = { workItem: false, publication: false };
  let queries = load(tables);
  let probedAt: number | undefined;
  let inFlight: Promise<CompiledQueries> | undefined;

  async function refresh(): Promise<CompiledQueries> {
    try {
      const found = await probe();
      if (found.workItem !== tables.workItem || found.publication !== tables.publication) {
        tables = found;
        queries = load(tables);
      }
      probedAt = now();
    } catch (error) {
      console.error('Probing the workflow tables failed; keeping the stand-ins', error);
    } finally {
      inFlight = undefined;
    }
    return queries;
  }

  return () => {
    if (tables.workItem && tables.publication) return Promise.resolve(queries);
    if (inFlight) return inFlight;
    if (probedAt !== undefined && now() - probedAt < retryMs) return Promise.resolve(queries);
    inFlight = refresh();
    return inFlight;
  };
}

/**
 * Serves the catalog queries (config/lakebase-queries). The app reads every catalog screen from Lakebase: the table
 * synced from the canonical products view plus the latest enrichment of each product, which the enrichment job loads
 * into its own schema.
 */
export function setupLakebaseQueryRoutes(appkit: AppKitWithLakebase) {
  const directory = join(process.cwd(), 'config', 'lakebase-queries');
  const schemas = { serving: readLakebaseSchema(), results: readResultsSchema(), app: readAppSchema().sql };
  const currentQueries = createQueryProvider({
    load: (tables) => loadLakebaseQueries(directory, schemas, tables),
    probe: () =>
      probeWorkflowTables(
        { query: (text, values) => appkit.lakebase.query(text, values) },
        { app: schemas.app, results: schemas.results }
      ),
  });

  appkit.server.extend((app) => {
    app.get('/api/lakebase-query/:key', async (req, res) => {
      const key = req.params.key;
      const query = (LEGACY_QUERY_KEYS as readonly string[]).includes(key)
        ? (await currentQueries()).get(key)
        : undefined;
      if (!query) {
        sendError(res, 404, 'LAKEBASE_QUERY_UNAVAILABLE');
        return;
      }
      const values: unknown[] = [];
      for (const name of query.parameters) {
        const value = req.query[name];
        if (typeof value !== 'string') {
          sendError(res, 400, 'MISSING_QUERY_PARAMETER', `Missing query parameter: ${name}`);
          return;
        }
        values.push(value);
      }
      for (const [name, schema] of Object.entries(Paging)) {
        if (query.parameters.includes(name) && !schema.safeParse(req.query[name]).success) {
          sendCatalogError(res, 400, 'INVALID_PAGING', `Invalid ${name}.`);
          return;
        }
      }
      try {
        res.json({ rows: await runLakebaseQuery(appkit.lakebase, query, values) });
      } catch (error) {
        console.error(`Lakebase read ${key} failed`, error);
        sendError(res, 500, 'LAKEBASE_QUERY_FAILED');
      }
    });
  });
}
