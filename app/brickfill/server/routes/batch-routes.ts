import type { Request, RequestHandler, Response } from 'express';
import { join } from 'node:path';
import { z } from 'zod';
import { readAppSchema } from '../app-config';
import { getAuthz, requireCapability } from '../authz';
import { capabilitiesFor } from '../authz/capabilities';
import { type BlockerPolicy, readBlockerPolicy } from '../blockers';
import { BATCH_ERRORS, type BatchErrorCode, sendBatchError } from '../batch/errors';
import { createBatchFlag } from '../batch/enabled';
import { type BatchPolicy, readBatchPolicy } from '../batch/policy';
import {
  type BatchDeps,
  cancelBatch,
  conflictOf,
  createBatch,
  getBatch,
  isBatchId,
  readEligibility,
  recordVerdict,
  releaseBatch,
} from '../batch/service';
import { ERROR_MESSAGES, sendError } from '../http-errors';
import { reviewer } from '../identity';
import { loadLakebaseQueries, readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { ProductEan } from '../manual-evidence';
import { probeWorkflowTables } from '../workflow';
import { createQueryProvider, runLakebaseQuery } from './lakebase-query-routes';
import { type AppKitWithLakebase, REJECT_REASONS } from './review-common';

/**
 * Guarded batch approval (design 4.8). The only place a list of products is approved, and the list is never the
 * client's: it names a category, the server picks the eligible products and draws the sample. Every route needs the
 * workspace setting `batch.enabled` (checked first: 403 BATCH_DISABLED to everyone while it is off) and the
 * `review.batch` capability.
 */

const CategoryId = z.string().min(1).max(200);
const CreateBody = z.object({ categoryId: CategoryId }).strict();
/** The hash the server gives: a SHA-256 in lower-case hex. Anything else is not something the server ever sent. */
const ReleaseBody = z.object({ eligibilityHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const VerdictBody = z
  .object({
    verdict: z.enum(['PASS', 'DEFECT']),
    defectReason: z.enum(REJECT_REASONS).optional(),
    note: z.string().max(4000).optional(),
    suggestRule: z
      .object({
        scope: z.enum(['ATTRIBUTE', 'SUBCATEGORY', 'CATEGORY']),
        attribute: z.string().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export function setupBatchRoutes(
  appkit: AppKitWithLakebase,
  options: { policy?: BatchPolicy; blockerPolicy?: BlockerPolicy; queryDirectory?: string } = {}
) {
  const { name: schemaName, sql: S } = readAppSchema();
  const results = readResultsSchema();
  const queries = createQueryProvider({
    load: (tables) =>
      loadLakebaseQueries(
        options.queryDirectory ?? join(process.cwd(), 'config', 'lakebase-queries'),
        { serving: readLakebaseSchema(), results, app: S },
        tables
      ),
    probe: () => probeWorkflowTables(appkit.lakebase, { app: S, results }),
  });
  const deps: BatchDeps = {
    db: appkit.lakebase,
    schemaName,
    S,
    results,
    policy: options.policy ?? readBatchPolicy(),
    blockerPolicy: options.blockerPolicy ?? readBlockerPolicy(),
    eligibleQuery: async () => {
      const query = (await queries()).get('batch_eligible');
      if (!query) throw new Error('The batch_eligible query is missing');
      return query;
    },
    runEligible: async (query, values) => runLakebaseQuery(appkit.lakebase, query, values),
  };
  // read at every request: turning the setting off takes effect at once, for everyone
  const flag = createBatchFlag(appkit.lakebase, S, { ttlMs: 0 });
  const mayBatch = requireCapability('review.batch');
  /**
   * The one guard of every batch route, in this order: an identity (401), then the workspace switch (403
   * BATCH_DISABLED to every identified person while it is off, whatever their role and however old the role cache),
   * then the capability (403 FORBIDDEN), derived from the person's roles with the switch known to be on, so the
   * role service's cached capability list (which may still reflect the switch as it was) never decides. So the answer
   * to a person never depends on their role or on cache timing. It stays a capability guard (`review.batch`) for the
   * route-table pins.
   */
  const gate: RequestHandler = async (req, res, next) => {
    const user = reviewer(req);
    if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
    if (!(await flag.refresh())) return sendBatchError(res, 403, 'BATCH_DISABLED');
    let allowed = false;
    try {
      const service = getAuthz();
      if (!service) throw new Error('the authorization service is not installed');
      // a fresh role read, never the remembered one: a role taken away (or granted) counts at once
      const access = await (service.accessNow ?? service.access).call(service, user.email);
      allowed = access.active && capabilitiesFor(access.roles, { batchEnabled: true }).includes(mayBatch.capability);
    } catch (error) {
      console.error('[authz] role lookup failed', (error as Error).message);
      return sendError(res, 503, 'AUTHZ_UNAVAILABLE');
    }
    if (!allowed)
      return res
        .status(403)
        .json({ code: 'FORBIDDEN', error: ERROR_MESSAGES.FORBIDDEN, capability: mayBatch.capability });
    next();
  };
  const guards = [Object.assign(gate, { capability: mayBatch.capability })];

  const fail = (res: Response, error: unknown, what: string) => {
    console.error(`Batch approval: ${what} failed`, error);
    sendBatchError(res, 500, 'BATCH_FAILED');
  };
  const actorOf = (req: Request, res: Response) => {
    const user = reviewer(req);
    if (!user) sendError(res, 401, 'UNIDENTIFIED_USER');
    return user;
  };
  const conflict = async (res: Response, code: BatchErrorCode, id: string, extra: Record<string, unknown> = {}) => {
    res.status(409).json({
      code,
      error: BATCH_ERRORS[code],
      ...extra,
      conflict: await conflictOf(deps.db, deps, id),
    });
  };
  const notFound = (res: Response) => sendBatchError(res, 404, 'BATCH_NOT_FOUND');
  const malformed = (res: Response) => sendBatchError(res, 400, 'INVALID_BATCH');

  appkit.server.extend((app) => {
    // What a batch drawn now would hold, and why the other products of the category cannot be in it.
    app.get('/api/review/batch/eligibility', ...guards, async (req, res) => {
      const user = actorOf(req, res);
      if (!user) return;
      const category = CategoryId.safeParse(req.query.category);
      if (!category.success) return sendBatchError(res, 400, 'INVALID_BATCH');
      try {
        const report = await readEligibility(deps, category.data, user.email);
        res.json({
          categoryId: category.data,
          eligible: report.eligible.length,
          eligibleTotal: report.eligibleTotal,
          scanned: report.scanned,
          truncated: report.truncated,
          maxSize: deps.policy.maxSize,
          sampleSize: report.sampleSize,
          eligibilityHash: report.hash,
          notEligible: report.notEligible,
        });
      } catch (error) {
        fail(res, error, 'eligibility');
      }
    });

    app.post('/api/review/batch', ...guards, async (req, res) => {
      const user = actorOf(req, res);
      if (!user) return;
      const body = CreateBody.safeParse(req.body);
      if (!body.success) return sendBatchError(res, 400, 'INVALID_BATCH');
      try {
        const created = await createBatch(deps, user, body.data.categoryId);
        if (created.kind === 'empty')
          return sendBatchError(res, 409, 'BATCH_EMPTY', { notEligible: created.report.notEligible });
        res.status(created.kind === 'created' ? 201 : 200).json({
          batch: created.batch,
          ...(created.kind === 'reused' ? { reused: true } : {}),
        });
      } catch (error) {
        fail(res, error, 'create');
      }
    });

    app.get('/api/review/batch/:id', ...guards, async (req, res) => {
      const id = req.params.id;
      if (!isBatchId(id)) return malformed(res);
      try {
        const batch = await getBatch(deps, id);
        if (!batch) return notFound(res);
        res.json({ batch });
      } catch (error) {
        fail(res, error, 'read');
      }
    });

    app.put('/api/review/batch/:id/sample/:ean', ...guards, async (req, res) => {
      const user = actorOf(req, res);
      if (!user) return;
      const id = req.params.id;
      if (!isBatchId(id)) return malformed(res);
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) return sendBatchError(res, 400, 'INVALID_EAN');
      const body = VerdictBody.safeParse(req.body);
      const input = body.success ? body.data : undefined;
      // a defect says why (a note when it is Other), exactly as a rejection does; a pass carries no reason
      const valid =
        input !== undefined &&
        (input.verdict === 'PASS'
          ? input.defectReason === undefined && input.suggestRule === undefined
          : input.defectReason !== undefined && (input.defectReason !== 'OTHER' || Boolean(input.note?.trim())));
      if (!valid) return sendBatchError(res, 400, 'INVALID_BATCH');
      try {
        const result = await recordVerdict(deps, user, id, ean.data, input);
        if (result.kind === 'ok') return void res.json({ batch: result.batch });
        if (result.kind === 'not_found') return notFound(res);
        if (result.kind === 'closed') return await conflict(res, 'BATCH_CLOSED', id);
        if (result.kind === 'not_in_sample') return sendBatchError(res, 404, 'NOT_IN_SAMPLE');
        return sendBatchError(res, 400, 'INVALID_BATCH');
      } catch (error) {
        fail(res, error, 'verdict');
      }
    });

    app.post('/api/review/batch/:id/release', ...guards, async (req, res) => {
      const user = actorOf(req, res);
      if (!user) return;
      const id = req.params.id;
      if (!isBatchId(id)) return malformed(res);
      const body = ReleaseBody.safeParse(req.body);
      if (!body.success) return sendBatchError(res, 400, 'INVALID_BATCH');
      try {
        const result = await releaseBatch(deps, user, id, body.data.eligibilityHash);
        switch (result.kind) {
          case 'not_found':
            return notFound(res);
          case 'closed':
            return await conflict(res, 'BATCH_CLOSED', id);
          case 'locked':
            return await conflict(res, 'BATCH_LOCKED', id, { reason: result.reason });
          case 'changed':
            return await conflict(res, 'BATCH_CHANGED', id, { dropped: result.dropped, eligibilityHash: result.hash });
          case 'too_small':
            return await conflict(res, 'SAMPLE_TOO_SMALL', id, {
              dropped: result.dropped,
              eligibilityHash: result.hash,
            });
          case 'released':
            res.json(result.result);
        }
      } catch (error) {
        fail(res, error, 'release');
      }
    });

    app.post('/api/review/batch/:id/cancel', ...guards, async (req, res) => {
      const user = actorOf(req, res);
      if (!user) return;
      const id = req.params.id;
      if (!isBatchId(id)) return malformed(res);
      try {
        const result = await cancelBatch(deps, id);
        if (result.kind === 'ok') return void res.json({ batch: result.batch });
        if (result.kind === 'not_found') return notFound(res);
        return await conflict(res, 'BATCH_CLOSED', id);
      } catch (error) {
        fail(res, error, 'cancel');
      }
    });
  });
}
