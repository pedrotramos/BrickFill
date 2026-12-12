import type { Application } from 'express';
import { z } from 'zod';
import { readAppSchema } from '../app-config';
import {
  type EnrichmentConfig,
  type EnrichmentRunState,
  type JobRunner,
  isActive,
  jobParameters,
  parseEnrichmentEans,
  readEnrichmentConfig,
  sdkJobRunner,
} from '../enrichment-job';
import { sendError } from '../http-errors';
import { requireCapability } from '../authz';
import { reviewer } from '../identity';
import { type LockingPool, type Queryable, withLock } from '../lakebase-lock';
import { readLakebaseSchema } from '../lakebase-queries';
import { type Row, text, timestamp } from '../settings-events';

interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

/** How long a finished request stays in the list, so the screens can announce the result. */
const RECENT_HOURS = 24;
const MAX_LISTED = 50;

/**
 * Requests to enrich products from the app. Each request starts one run of "BrickFill · Enrichment" with the `ean`
 * parameter, so the screens and the scheduled batch share one code path: the same evidence rules, the same load to
 * Lakebase, the same review queue. The app only records who asked, for which products and which run; the run itself
 * is the source of truth for the state (the Jobs API is read for the requests still open).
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

const RequestBody = z.object({ eans: z.array(z.unknown()).max(1000) });

interface RequestView {
  id: string;
  runId: string;
  eans: string[];
  requestedBy: string;
  requestedAt: string | null;
  state: EnrichmentRunState;
  runUrl: string | null;
  message: string | null;
}

const isState = (value: unknown): value is EnrichmentRunState =>
  value === 'QUEUED' || value === 'RUNNING' || value === 'SUCCEEDED' || value === 'FAILED';

function view(row: Row, extra: { runUrl?: string | null; message?: string | null } = {}): RequestView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    eans: Array.isArray(row.product_eans) ? row.product_eans.map(String) : [],
    requestedBy: text(row.requested_by) ?? '',
    requestedAt: timestamp(row.requested_at),
    state: isState(row.state) ? row.state : 'QUEUED',
    runUrl: extra.runUrl ?? null,
    message: extra.message ?? null,
  };
}

export async function setupEnrichmentRoutes(
  appkit: AppKitWithLakebase,
  config: EnrichmentConfig = readEnrichmentConfig(),
  runner: JobRunner | null = config.jobId === null ? null : sdkJobRunner()
) {
  const { sql: S } = readAppSchema();
  const products = `${readLakebaseSchema()}.products`;

  if (process.env.NODE_ENV !== 'development') {
    for (const statement of ddl(S)) await appkit.lakebase.query(statement);
  }

  /** Requests of the last day, the open ones brought up to date from the Jobs API. */
  async function recentRequests(ean?: string): Promise<RequestView[]> {
    const found = await appkit.lakebase.query(
      `SELECT id, run_id, product_eans, requested_by, requested_at, state
       FROM ${S}.enrichment_request
       WHERE requested_at > NOW() - make_interval(hours => $1)
         AND ($2::text IS NULL OR $2 = ANY(product_eans))
       ORDER BY requested_at DESC LIMIT ${MAX_LISTED}`,
      [RECENT_HOURS, ean ?? null]
    );
    return Promise.all(
      found.rows.map(async (row) => {
        const stored = view(row);
        if (!runner || !isActive(stored.state)) return stored;
        try {
          const run = await runner.run(Number(row.run_id));
          if (run.state !== stored.state) {
            await appkit.lakebase.query(
              `UPDATE ${S}.enrichment_request
               SET state = $2, finished_at = CASE WHEN $2 IN ('SUCCEEDED', 'FAILED') THEN NOW() END
               WHERE id = $1`,
              [row.id, run.state]
            );
          }
          return { ...stored, state: run.state, runUrl: run.url, message: run.message };
        } catch (error) {
          // the last known state stays: a Jobs API hiccup must not hide the request
          console.error('Could not read the enrichment run', row.run_id, error);
          return stored;
        }
      })
    );
  }

  const mayRequest = requireCapability('enrich.request');
  appkit.server.extend((app) => {
    app.get('/api/enrichment/requests', async (req, res) => {
      const ean = typeof req.query.ean === 'string' ? parseEnrichmentEans([req.query.ean], 1) : null;
      if (ean && !ean.ok) {
        sendError(res, 400, 'INVALID_EAN');
        return;
      }
      try {
        res.json({ requests: await recentRequests(ean?.ok ? ean.eans[0] : undefined) });
      } catch (error) {
        console.error('Could not list the enrichment requests', error);
        sendError(res, 500, 'ENRICHMENT_LOAD_FAILED');
      }
    });

    app.post('/api/enrichment/requests', mayRequest, async (req, res) => {
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      if (!runner || config.jobId === null) {
        sendError(res, 503, 'ENRICHMENT_DISABLED');
        return;
      }
      const body = RequestBody.safeParse(req.body);
      const parsed = body.success ? parseEnrichmentEans(body.data.eans, config.maxProducts) : null;
      if (!parsed || !parsed.ok) {
        sendError(
          res,
          400,
          parsed?.code ?? 'INVALID_EAN',
          parsed?.code === 'ENRICHMENT_TOO_MANY' ? `Select at most ${config.maxProducts} products.` : undefined
        );
        return;
      }
      const { eans } = parsed;
      const jobId = config.jobId;
      try {
        const known = await appkit.lakebase.query(
          `SELECT gtin::text AS ean FROM ${products} WHERE gtin::text = ANY($1::text[]) AND COALESCE(is_active, TRUE)`,
          [eans]
        );
        if (known.rows.length !== eans.length) {
          sendError(res, 404, 'NOT_FOUND', 'Some of these products are not in the catalog.');
          return;
        }
        // One request at a time decides, so two people never start the same product twice.
        const outcome = await withLock(appkit.lakebase.pool, `${S}.enrichment-request`, async (client) => {
          const open = (await recentRequests()).filter((item) => isActive(item.state));
          if (open.some((item) => item.eans.some((value) => eans.includes(value)))) return { conflict: true as const };
          const runId = await runner.start(jobId, jobParameters(eans));
          const inserted = await client.query(
            `INSERT INTO ${S}.enrichment_request (run_id, product_eans, requested_by, requested_by_id)
             VALUES ($1, $2::text[], $3, $4) RETURNING id, run_id, product_eans, requested_by, requested_at, state`,
            [runId, eans, user.email, user.id]
          );
          await client.query(
            `INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
             SELECT ean, 'ENRICHMENT_REQUESTED', 'enrichment.run', NULL, $2, 'Enrichment requested in the app.', $3, $4
             FROM unnest($1::text[]) AS ean`,
            [eans, String(runId), user.email, user.id]
          );
          return { conflict: false as const, request: view(inserted.rows[0] as Row) };
        });
        if (outcome.conflict) {
          sendError(res, 409, 'ENRICHMENT_IN_PROGRESS');
          return;
        }
        res.status(202).json(outcome.request);
      } catch (error) {
        console.error('Could not start the enrichment job', error);
        sendError(res, 502, 'ENRICHMENT_START_FAILED');
      }
    });
  });
}
