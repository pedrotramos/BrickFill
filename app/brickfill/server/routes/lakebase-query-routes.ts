import { join } from 'node:path';
import type { Application } from 'express';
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

/**
 * Serves the catalog queries (config/lakebase-queries). The app reads every catalog screen from Lakebase: the table
 * synced from the canonical products view plus the latest enrichment of each product, which the enrichment job loads
 * into its own schema.
 */
export function setupLakebaseQueryRoutes(appkit: AppKitWithLakebase) {
  const directory = join(process.cwd(), 'config', 'lakebase-queries');
  const schemas = { serving: readLakebaseSchema(), results: readResultsSchema(), app: readAppSchema().sql };
  // The workflow fragment reads two tables that later changes create (runs, publication). The queries are compiled
  // against what exists, and again once the missing ones appear (a newer version migrated the database): checked at
  // most every WORKFLOW_PROBE_MS while one is missing, never once both exist.
  let tables: WorkflowTables = { workItem: false, publication: false };
  let queries = loadLakebaseQueries(directory, schemas, tables);
  let probedAt = 0;
  const complete = () => tables.workItem && tables.publication;
  async function currentQueries() {
    if (complete() || Date.now() - probedAt < WORKFLOW_PROBE_MS) return queries;
    probedAt = Date.now();
    try {
      const found = await probeWorkflowTables(
        { query: (text, values) => appkit.lakebase.query(text, values) },
        { app: schemas.app, results: schemas.results }
      );
      if (found.workItem !== tables.workItem || found.publication !== tables.publication) {
        tables = found;
        queries = loadLakebaseQueries(directory, schemas, tables);
      }
    } catch (error) {
      console.error('Probing the workflow tables failed; keeping the stand-ins', error);
    }
    return queries;
  }

  appkit.server.extend((app) => {
    app.get('/api/lakebase-query/:key', async (req, res) => {
      const query = (await currentQueries()).get(req.params.key);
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
      try {
        res.json({ rows: await runLakebaseQuery(appkit.lakebase, query, values) });
      } catch (error) {
        console.error(`Lakebase read ${req.params.key} failed`, error);
        sendError(res, 500, 'LAKEBASE_QUERY_FAILED');
      }
    });
  });
}
