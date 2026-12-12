import type { Application, Request, Response } from 'express';
import { readAppSchema, readTimezone } from '../app-config';
import { getAuthz, requireCapability, type Authz } from '../authz';
import { shouldRunMigrations } from '../db/migrate';
import {
  type EnrichmentConfig,
  type JobRunner,
  isActive,
  isDispatchEnabled,
  parseEnrichmentEans,
  readEnrichmentConfig,
  sdkJobRunner,
} from '../enrichment-job';
import { createDispatcher, type Dispatcher } from '../enrichment/dispatcher';
import { EnrichmentError, sendEnrichmentError } from '../enrichment/errors';
import { refreshEventLog } from '../enrichment/events';
import { queriesDirectory } from '../enrichment/facts';
import { createQueue, parsePlanInput, type EnrichmentQueue, type Person } from '../enrichment/queue';
import { PlanStore } from '../enrichment/plan-store';
import { createReconciler, type Reconciler } from '../enrichment/reconciler';
import { DEFAULT_STALE_AFTER_MINUTES, createRuns, workspaceHost, type Runs } from '../enrichment/runs';
import { derivedState, ITEM_COUNTS_SQL } from '../enrichment/states';
import { startWorker, type Worker } from '../enrichment/worker';
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import { type LockingPool, type Queryable } from '../lakebase-lock';
import { readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { type Row, text, timestamp } from '../settings-events';
import { setupRunsRoutes } from './runs-routes';

interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

/** How long a finished request stays in the list, so the screens can announce the result. */
const RECENT_HOURS = 24;
const MAX_LISTED = 50;

export interface EnrichmentOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  authz?: Authz;
  /** Start the dispatcher and reconciler timers (default: when the job is configured). Tests pass false. */
  startWorker?: boolean;
  /** Whether a plan collects images unless the person says otherwise (default true). Tests pass false. */
  collectDefault?: boolean;
}

/** What the routes and the timers share; returned so a test (or a shutdown hook) can reach the parts. */
export interface EnrichmentModule {
  queue: EnrichmentQueue;
  runs: Runs;
  dispatcher: Dispatcher;
  reconciler: Reconciler;
  worker: Worker | null;
  stop(): void;
}

type EnrichmentState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

interface RequestView {
  id: string;
  runId: string | null;
  eans: string[];
  requestedBy: string;
  requestedAt: string | null;
  state: EnrichmentState;
  source: string;
  counts: { total: number; queued: number; running: number; succeeded: number; failed: number; cancelled: number };
  runUrl: string | null;
  message: string | null;
}

/**
 * The previous release's own DDL, left untouched on purpose (BE-2: the route files' `ddl()` blocks go in a later
 * cleanup). It is a no-op: the migrations run first and create the table (000_baseline, 030_runs).
 */
const ddl = (S: string) => [
  `CREATE TABLE IF NOT EXISTS ${S}.enrichment_request (
    id BIGSERIAL PRIMARY KEY,
    run_id BIGINT NOT NULL,
    product_eans TEXT[] NOT NULL,
    requested_by TEXT NOT NULL,
    requested_by_id TEXT NOT NULL,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    state TEXT NOT NULL DEFAULT 'QUEUED',
    finished_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS enrichment_request_recent_idx ON ${S}.enrichment_request (requested_at DESC)`,
];

const person = (req: Request): Person | undefined => reviewer(req) ?? undefined;

/** The one place that turns a thrown service error into the response; anything else is the route's own failure. */
function fail(res: Response, error: unknown, fallback: Parameters<typeof sendEnrichmentError>[2], status = 500) {
  if (error instanceof EnrichmentError) return sendEnrichmentError(res, error.status, error.code, error.extra);
  console.error(`[enrichment] ${fallback}`, (error as Error).message);
  sendEnrichmentError(res, status, fallback);
}

/**
 * Requests to enrich products (design 4.5, 4.13), backed by the work queue of migration 030_runs:
 * - POST /api/enrichment/plan: a dry run (what runs, what reopens, what is skipped and why, the cost, the limits).
 * - POST /api/enrichment/requests {planId, idempotencyKey, collectImages}: queues it, idempotently; never starts a run.
 * - GET /api/enrichment/requests: the recent requests, their state derived from their work items.
 * The dispatcher (every 30 s) starts the one queue run; the reconciler (every 60 s) closes the runs that died. The runs
 * API is in runs-routes.ts. Nothing here calls the Jobs API from a request handler.
 */
export async function setupEnrichmentRoutes(
  appkit: AppKitWithLakebase,
  config: EnrichmentConfig = readEnrichmentConfig(),
  runner: JobRunner | null = config.jobId === null ? null : sdkJobRunner(),
  options: EnrichmentOptions = {}
): Promise<EnrichmentModule> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const { sql: S } = readAppSchema(env);
  const schemas = { app: S, results: readResultsSchema(env), serving: readLakebaseSchema(env) };
  const authz = options.authz ?? getAuthz();
  if (!authz) throw new Error('The authz step must run before the enrichment routes.');

  if (env.NODE_ENV !== 'development') {
    for (const statement of ddl(S)) await appkit.lakebase.query(statement);
  }

  // the event log gains its run branch once the job's run_event table exists: look again at every start
  if (shouldRunMigrations(env)) await refreshEventLog(appkit.lakebase, S);

  const concurrency = Number(env.ENRICHMENT_CONCURRENCY);
  const staleAfter = Number(env.ENRICHMENT_STALE_AFTER_MINUTES);
  const queue = createQueue({
    db: appkit.lakebase,
    schemas,
    authz,
    config,
    now,
    timezone: readTimezone(env),
    plans: new PlanStore(),
    directory: queriesDirectory(),
    concurrency: Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : 2,
    collectDefault: options.collectDefault ?? true,
  });
  const runs = createRuns({
    db: appkit.lakebase,
    schemas,
    runner,
    jobId: config.jobId,
    now,
    host: workspaceHost(env),
    staleAfterMinutes: Number.isFinite(staleAfter) && staleAfter > 0 ? staleAfter : DEFAULT_STALE_AFTER_MINUTES,
  });
  const dispatcher = createDispatcher({
    db: appkit.lakebase,
    schema: S,
    runner,
    config,
    enabled: isDispatchEnabled(env),
  });
  const reconciler = createReconciler({ db: appkit.lakebase, schema: S, runner, now });
  const worker =
    (options.startWorker ?? config.jobId !== null) && runner ? startWorker({ dispatcher, reconciler }) : null;
  const module: EnrichmentModule = { queue, runs, dispatcher, reconciler, worker, stop: () => worker?.stop() };

  const listRows = async (ean: string | null): Promise<RequestView[]> => {
    const since = new Date(now().getTime() - RECENT_HOURS * 3_600_000).toISOString();
    const found = await appkit.lakebase.query(
      `SELECT r.id, r.run_id, r.product_eans, r.requested_by, r.requested_at, r.source, a.*,
              ${derivedState('a', 'r.state')} AS state, r.state AS stored_state
       FROM ${S}.enrichment_request r
       CROSS JOIN LATERAL (
         SELECT ${ITEM_COUNTS_SQL},
                COALESCE(array_agg(w.ean ORDER BY w.id), '{}'::text[]) AS item_eans,
                max(w.job_run_id) AS job_run_id
         FROM ${S}.work_item w WHERE w.request_id = r.id
       ) a
       WHERE (r.requested_at > $1::timestamptz OR a.queued + a.running > 0)
         AND ($2::text IS NULL OR $2 = ANY(CASE WHEN a.total > 0 THEN a.item_eans ELSE r.product_eans END))
       ORDER BY r.requested_at DESC, r.id DESC LIMIT ${MAX_LISTED}`,
      [since, ean]
    );
    const host = workspaceHost(env);
    return Promise.all(
      found.rows.map(async (row: Row): Promise<RequestView> => {
        const hasItems = Number(row.total) > 0;
        const jobRunId = hasItems ? row.job_run_id : row.run_id;
        let state = String(row.state) as EnrichmentState;
        let message: string | null = null;
        let runUrl =
          host && config.jobId !== null && jobRunId !== null && jobRunId !== undefined
            ? `${host}/jobs/${config.jobId}/runs/${String(jobRunId)}`
            : null;
        // a request of the previous release has no items: its Jobs run is the source of truth, as it was
        if (!hasItems && runner && row.run_id !== null && (state === 'QUEUED' || state === 'RUNNING')) {
          try {
            const live = await runner.run(Number(row.run_id));
            if (live.state !== state) {
              state = live.state;
              await appkit.lakebase.query(
                `UPDATE ${S}.enrichment_request
                 SET state = $2, finished_at = CASE WHEN $2 IN ('SUCCEEDED', 'FAILED') THEN NOW() END WHERE id = $1`,
                [row.id, live.state]
              );
            }
            runUrl = live.url ?? runUrl;
            message = live.message;
          } catch (error) {
            console.error('Could not read the enrichment run', row.run_id, (error as Error).message);
          }
        }
        return {
          id: String(row.id),
          runId: jobRunId === null || jobRunId === undefined ? null : String(jobRunId),
          eans: hasItems
            ? (row.item_eans as string[]).map(String)
            : Array.isArray(row.product_eans)
              ? row.product_eans.map(String)
              : [],
          requestedBy: text(row.requested_by) ?? '',
          requestedAt: timestamp(row.requested_at),
          state,
          source: String(row.source),
          counts: {
            total: Number(row.total),
            queued: Number(row.queued),
            running: Number(row.running),
            succeeded: Number(row.succeeded),
            failed: Number(row.failed),
            cancelled: Number(row.cancelled),
          },
          runUrl,
          message,
        };
      })
    );
  };

  appkit.server.extend((app) => {
    app.get('/api/enrichment/requests', requireCapability('runs.read'), async (req, res) => {
      const raw = typeof req.query.ean === 'string' ? parseEnrichmentEans([req.query.ean], 1) : null;
      if (raw && !raw.ok) return sendError(res, 400, 'INVALID_EAN');
      try {
        res.json({ requests: await listRows(raw?.ok ? raw.eans[0]! : null) });
      } catch (error) {
        console.error('Could not list the enrichment requests', error);
        sendError(res, 500, 'ENRICHMENT_LOAD_FAILED');
      }
    });

    app.post('/api/enrichment/plan', requireCapability('enrich.request'), async (req, res) => {
      const user = person(req);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        res.json(await queue.plan(user, parsePlanInput(req.body, config.maxProducts)));
      } catch (error) {
        fail(res, error, 'ENRICHMENT_PLAN_FAILED');
      }
    });

    app.post('/api/enrichment/requests', requireCapability('enrich.request'), async (req, res) => {
      const user = person(req);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const confirmation = await queue.confirm(user, req.body);
        res.status(confirmation.status).json(confirmation.body);
      } catch (error) {
        fail(res, error, 'ENRICHMENT_QUEUE_FAILED');
      }
    });
  });

  setupRunsRoutes(appkit, module, { authz, config });
  return module;
}

export { isActive };
