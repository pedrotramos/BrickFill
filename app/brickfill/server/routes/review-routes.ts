import { sendError } from '../http-errors';
import { requireCapability } from '../authz';
import { reviewer } from '../identity';
import { withLock } from '../lakebase-lock';
import { ProductEan } from '../manual-evidence';
import { currentRun, decisionApplies, decisionProblem } from '../review-decision';
import { RunId, lastEventOf, lastEventQuery, productKey, type ReviewContext } from './review-common';
import { z } from 'zod';

const ReviewBody = z.object({
  status: z.enum(['PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED']),
  // no assignee: the person responsible for a decision is always the signed-in user, never a typed name
  notes: z.string().max(4000).optional().default(''),
  runId: RunId,
  /** Latest audit event the page showed (review-state lastEventId): a newer one means the product changed. */
  basedOnEventId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .nullable()
    .optional()
    .transform((value) => (value === null || value === undefined ? null : String(value))),
});

/** The review state of a product and its decision (approve, reject, send to review). */
export function setupReviewRoutes(context: ReviewContext) {
  const { appkit, schemaName, S, results } = context;
  const mayDecide = requireCapability('review.decide');
  appkit.server.extend((app) => {
    app.get('/api/products/:ean/review-state', async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) {
        sendError(res, 400, 'INVALID_EAN');
        return;
      }
      try {
        const current = await currentRun(appkit.lakebase, results, ean.data);
        const [review, overrides, events, evidence, lastEvent] = await Promise.all([
          appkit.lakebase.query(
            `SELECT product_ean, status, assignee, notes, updated_by, updated_at, run_id
             FROM ${S}.product_review WHERE product_ean = $1`,
            [ean.data]
          ),
          appkit.lakebase.query(
            `SELECT id, attribute_code, attribute_name, value, reason, created_by, created_at
             FROM ${S}.attribute_override
             WHERE product_ean = $1 AND active = TRUE ORDER BY created_at DESC`,
            [ean.data]
          ),
          appkit.lakebase.query(
            `SELECT id, event_type, field_key, before_value, after_value, reason, actor, created_at
             FROM ${S}.audit_event WHERE product_ean = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
            [ean.data]
          ),
          // Evidence of the current value of each attribute: the active edit's, or the AI value's when not edited
          // (only the evidence attached on the current run: a new run may have changed the value).
          appkit.lakebase.query(
            `SELECT e.id, e.attribute_code, e.attribute_name, e.override_id, e.source_url, e.excerpt, e.note,
                    e.screenshot_path, e.created_by, e.created_at
             FROM ${S}.attribute_evidence e
             LEFT JOIN ${S}.attribute_override o
               ON o.product_ean = e.product_ean AND o.attribute_code = e.attribute_code AND o.active = TRUE
             WHERE e.product_ean = $1 AND e.active = TRUE
               AND e.override_id IS NOT DISTINCT FROM o.id
               AND (e.override_id IS NOT NULL OR e.run_id = $2::text
                    OR (e.run_id IS NULL AND e.created_at >= $3::timestamptz))
             ORDER BY e.created_at DESC`,
            [ean.data, current?.runId ?? null, current?.createdAt ?? null]
          ),
          appkit.lakebase.query(lastEventQuery(S), [ean.data]),
        ]);
        const row = review.rows[0];
        const runId = typeof row?.run_id === 'string' ? row.run_id : null;
        const at = row?.updated_at instanceof Date || typeof row?.updated_at === 'string' ? row.updated_at : null;
        res.json({
          // applies: the decision was made on the result shown now (a re-enriched product needs a new one)
          review: row ? { ...row, applies: decisionApplies({ runId, at }, current) } : null,
          overrides: overrides.rows,
          events: events.rows,
          evidence: evidence.rows,
          currentRunId: current?.runId ?? null,
          lastEventId: lastEventOf(lastEvent.rows),
          // who a decision saved now is recorded as (the Databricks Apps sign-in); null when not identified
          currentUser: reviewer(req)?.email ?? null,
        });
      } catch (error) {
        console.error('Failed to load review state', error);
        sendError(res, 500, 'REVIEW_LOAD_FAILED');
      }
    });

    app.put('/api/products/:ean/review', mayDecide, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const body = ReviewBody.safeParse(req.body);
      if (!ean.success || !body.success) {
        sendError(res, 400, 'INVALID_REVIEW');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        const saved = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          // A decision holds for the run and the edits the reviewer saw; checked under the product's lock.
          const run = await currentRun(client, results, ean.data);
          const lastEvent = await client.query(lastEventQuery(S), [ean.data]);
          const problem = decisionProblem(body.data, run, lastEventOf(lastEvent.rows));
          if (problem) return { problem };
          const current = await client.query(`SELECT status FROM ${S}.product_review WHERE product_ean = $1`, [
            ean.data,
          ]);
          const previousValue = current.rows[0]?.status;
          const previous = typeof previousValue === 'string' ? previousValue : null;
          const result = await client.query(
            `INSERT INTO ${S}.product_review
               (product_ean, status, assignee, notes, updated_by, updated_at, run_id)
             VALUES ($1, $2, $3, $4, $5, NOW(), $6)
             ON CONFLICT (product_ean) DO UPDATE SET
               status = EXCLUDED.status, assignee = EXCLUDED.assignee, notes = EXCLUDED.notes,
               updated_by = EXCLUDED.updated_by, updated_at = NOW(), run_id = EXCLUDED.run_id
             RETURNING product_ean, status, assignee, notes, updated_by, updated_at, run_id`,
            [ean.data, body.data.status, user.email, body.data.notes, user.email, run?.runId ?? null]
          );
          await client.query(
            `INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
             VALUES ($1, 'REVIEW_UPDATED', 'review.status', $2, $3, $4, $5, $6)`,
            [ean.data, previous, body.data.status, body.data.notes, user.email, user.id]
          );
          return { row: result.rows[0] };
        });
        if (saved.problem) {
          sendError(res, 409, saved.problem);
          return;
        }
        res.json(saved.row);
      } catch (error) {
        console.error('Failed to update review', error);
        sendError(res, 500, 'REVIEW_SAVE_FAILED');
      }
    });
  });
}
