import type { Request, RequestHandler, Response } from 'express';
import { join } from 'node:path';
import { z } from 'zod';
import { readAppSchema } from '../app-config';
import { requireCapability } from '../authz';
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
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import { loadLakebaseQueries, readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { ProductEan } from '../manual-evidence';
import { probeWorkflowTables } from '../workflow';
import { createQueryProvider, runLakebaseQuery } from './lakebase-query-routes';
import { type AppKitWithLakebase, REJECT_REASONS } from './review-common';

/**
 * Guarded batch approval (design 4.8). The only place a list of products is approved, and the list is never the
 * client's: it names a category, the server picks the eligible products and draws the sample. Every route needs the
 * `review.batch` capability and the workspace setting `batch.enabled`.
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
  const switchedOn: RequestHandler = async (_req, res, next) => {
    if (await flag.refresh()) return next();
    sendBatchError(res, 403, 'BATCH_DISABLED');
  };
  const guards = [mayBatch, switchedOn];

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
