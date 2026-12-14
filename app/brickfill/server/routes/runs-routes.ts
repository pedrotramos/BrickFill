import type { Application } from 'express';
import { z } from 'zod';
import type { Access, Authz } from '../authz';
import { requireCapability } from '../authz';
import type { EnrichmentConfig } from '../enrichment-job';
import { EnrichmentError, sendEnrichmentError } from '../enrichment/errors';
import { parseRunId, retryableCodes } from '../enrichment/runs';
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import type { EnrichmentModule } from './enrichment-routes';

interface AppKit {
  server: { extend(fn: (app: Application) => void): void };
}

const Since = z.iso.datetime({ offset: true });

/**
 * The runs API (design 4.5, ui-spec 8). A run is a request with its items; its id is the request id.
 * - GET /api/runs?since: the runs with activity since then (default a week) and every open one.
 * - GET /api/runs/:id: one run with an entry per product (stage, state, error code, credits, duration, Jobs run link).
 * - POST /api/runs/:id/cancel: queued items are cancelled at once, running ones are asked to stop.
 * - POST /api/runs/retry {runId}: a PLAN for the retryable failures of that run; nothing is spent until it is confirmed.
 */
export function setupRunsRoutes(
  appkit: AppKit,
  module: EnrichmentModule,
  options: { authz: Authz; config: EnrichmentConfig; retryable?: () => Set<string> }
): void {
  const { runs, queue } = module;
  const retryable = options.retryable ?? (() => retryableCodes());
  const fail = (
    res: Parameters<typeof sendEnrichmentError>[0],
    error: unknown,
    fallback: 'RUNS_LOAD_FAILED' | 'RUN_CANCEL_FAILED' | 'ENRICHMENT_PLAN_FAILED'
  ) => {
    if (error instanceof EnrichmentError) return sendEnrichmentError(res, error.status, error.code, error.extra);
    console.error(`[runs] ${fallback}`, (error as Error).message);
    sendEnrichmentError(res, 500, fallback);
  };

  appkit.server.extend((app) => {
    app.get('/api/runs', requireCapability('runs.read'), async (req, res) => {
      let since: Date | null = null;
      if (req.query.since !== undefined) {
        const parsed = Since.safeParse(req.query.since);
        if (!parsed.success) return sendEnrichmentError(res, 400, 'INVALID_RUN');
        since = new Date(parsed.data);
      }
      try {
        res.json({ runs: await runs.list(since) });
      } catch (error) {
        fail(res, error, 'RUNS_LOAD_FAILED');
      }
    });

    // registered before /:id so "retry" is never read as an id
    app.post('/api/runs/retry', requireCapability('enrich.request'), async (req, res) => {
      const user = reviewer(req);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const runId = parseRunId((req.body as { runId?: unknown } | undefined)?.runId);
        const eans = await runs.retryEans(runId, retryable());
        res.json(await queue.plan(user, { kind: 'RETRY', eans, runId }));
      } catch (error) {
        fail(res, error, 'ENRICHMENT_PLAN_FAILED');
      }
    });

    app.get('/api/runs/:id', requireCapability('runs.read'), async (req, res) => {
      try {
        res.json(await runs.detail(parseRunId(req.params.id)));
      } catch (error) {
        fail(res, error, 'RUNS_LOAD_FAILED');
      }
    });

    app.post('/api/runs/:id/cancel', requireCapability('enrich.request'), async (req, res) => {
      const user = reviewer(req);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const access = res.locals.access as Access;
        const raw = (req.body as { reason?: unknown } | undefined)?.reason;
        if (raw !== undefined && (typeof raw !== 'string' || raw.length > 500)) {
          return sendEnrichmentError(res, 400, 'INVALID_RUN');
        }
        const reason = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
        res.json(await runs.cancel(parseRunId(req.params.id), user, access, reason));
      } catch (error) {
        fail(res, error, 'RUN_CANCEL_FAILED');
      }
    });
  });
}
