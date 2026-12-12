import { join } from 'node:path';
import { z } from 'zod';
import { readAppSchema } from '../app-config';
import { requireCapability } from '../authz';
import { computeBlockers, readBlockerPolicy, type BlockerPolicy } from '../blockers';
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import { readLakebaseSchema, loadLakebaseQueries } from '../lakebase-queries';
import { withLock } from '../lakebase-lock';
import { ProductEan } from '../manual-evidence';
import { type CurrentRun, currentRun, decisionApplies } from '../review-decision';
import { probeWorkflowTables } from '../workflow';
import { createQueryProvider, runLakebaseQuery } from './lakebase-query-routes';
import {
  REJECT_REASONS,
  RunId,
  isRejectReason,
  lastEventOf,
  lastEventQuery,
  productKey,
  readConflict,
  sendConflict,
  type ReviewContext,
} from './review-common';

const ReviewBody = z.object({
  status: z.enum(['PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED']),
  // no assignee: the person responsible for a decision is always the signed-in user, never a typed name
  notes: z.string().max(4000).optional().default(''),
  /** The note of a rejection (the same text as `notes`; either name is accepted). */
  note: z.string().max(4000).optional(),
  /** Why a product is rejected: required with REJECTED, ignored with any other status. */
  reasonCode: z.string().max(100).optional(),
  /** Offer the reason as a rule for the Rules screen, scoped to the product's subcategory, category or attribute. */
  suggestRule: z
    .object({
      scope: z.enum(['ATTRIBUTE', 'SUBCATEGORY', 'CATEGORY']),
      attribute: z.string().min(1).max(1000).optional(),
    })
    .optional(),
  runId: RunId,
  /** Latest audit event the page showed (review-state lastEventId): a newer one means the product changed. */
  basedOnEventId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .nullable()
    .optional()
    .transform((value) => (value === null || value === undefined ? null : String(value))),
});

/** The review state of a product and its decision (approve, reject, send to review). */
export function setupReviewRoutes(
  context: ReviewContext,
  options: { policy?: BlockerPolicy; queryDirectory?: string } = {}
) {
  const { appkit, schemaName, S, results } = context;
  const policy = options.policy ?? readBlockerPolicy();
  const schemas = { S, results };
  const queries = createQueryProvider({
    load: (tables) =>
      loadLakebaseQueries(
        options.queryDirectory ?? join(process.cwd(), 'config', 'lakebase-queries'),
        { serving: readLakebaseSchema(), results, app: readAppSchema().sql },
        tables
      ),
    probe: () => probeWorkflowTables(appkit.lakebase, { app: S, results }),
  });
  /** An approval or a rejection holds for the run and the edits the page showed; every status is checked. */
  const stale = (
    request: { runId: string | null; basedOnEventId: string | null },
    run: CurrentRun | undefined,
    lastEventId: string | null
  ) => request.runId !== (run?.runId ?? null) || request.basedOnEventId !== lastEventId;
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
                    OR (e.run_id IS NULL AND e.created_at >= ${resultSince(current)}))
             ORDER BY e.created_at DESC`,
            [ean.data, current?.runId ?? null]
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
      const { status, suggestRule } = body.data;
      const written = body.data.note ?? body.data.notes;
      const note = written.trim() ? written : '';
      const rejecting = status === 'REJECTED';
      const reasonCode = rejecting ? body.data.reasonCode : undefined;
      if (rejecting && (!isRejectReason(reasonCode) || (reasonCode === 'OTHER' && !note.trim()))) {
        sendError(res, 400, 'REASON_REQUIRED');
        return;
      }
      try {
        const saved = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          // A decision holds for the run and the edits the reviewer saw; checked under the product's lock, for every
          // status (a send to review or a reset on an outdated page would otherwise overwrite someone's work).
          const run = await currentRun(client, results, ean.data);
          const lastEventId = lastEventOf((await client.query(lastEventQuery(S), [ean.data])).rows);
          if (stale(body.data, run, lastEventId)) {
            return {
              problem: 'REVIEW_STALE' as const,
              conflict: await readConflict(client, S, ean.data, body.data.basedOnEventId),
            };
          }
          if (status === 'APPROVED') {
            if (!run?.hasContent) {
              return {
                problem: 'NOTHING_TO_APPROVE' as const,
                conflict: await readConflict(client, S, ean.data, lastEventId),
              };
            }
            const { blockers } = await computeBlockers(client, schemas, ean.data, run, {
              approver: user.email,
              policy,
            });
            if (blockers.length) {
              return {
                problem: 'BLOCKED' as const,
                blockers,
                conflict: await readConflict(client, S, ean.data, lastEventId),
              };
            }
          }
          let suggestionId: string | null = null;
          if (rejecting && suggestRule && isRejectReason(reasonCode)) {
            const product = await client.query(
              `SELECT category_id, subcategory_id FROM ${results}.product_enrichment WHERE ean = $1`,
              [ean.data]
            );
            const scopeId = product.rows[0]?.[suggestRule.scope === 'CATEGORY' ? 'category_id' : 'subcategory_id'];
            const attribute = suggestRule.scope === 'ATTRIBUTE' ? suggestRule.attribute : undefined;
            const attributeExists =
              attribute === undefined
                ? false
                : (
                    await client.query(
                      `SELECT 1 FROM ${results}.product_attribute WHERE ean = $1 AND run_id = $2 AND attribute_code = $3 LIMIT 1`,
                      [ean.data, run?.runId, attribute]
                    )
                  ).rows.length > 0;
            if (typeof scopeId !== 'string' || (suggestRule.scope === 'ATTRIBUTE' && !attributeExists)) {
              return { problem: 'INVALID_REVIEW' as const };
            }
            const suggestion = await client.query(
              `INSERT INTO ${S}.rule_suggestion (scope, scope_id, attribute_id, reason_code, example_eans, created_by)
               VALUES ($1, $2, $3, $4, ARRAY[$5::text], $6)
               ON CONFLICT (scope, scope_id, COALESCE(attribute_id, ''), reason_code) WHERE status = 'OPEN'
               DO UPDATE SET
                 example_eans = CASE WHEN $5::text = ANY (${S}.rule_suggestion.example_eans)
                                     THEN ${S}.rule_suggestion.example_eans
                                     ELSE ${S}.rule_suggestion.example_eans || $5::text END,
                 updated_by = $6, updated_at = NOW()
               RETURNING id::text AS id`,
              [suggestRule.scope, scopeId, attribute ?? null, reasonCode, ean.data, user.email]
            );
            suggestionId = String(suggestion.rows[0]?.id);
          }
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
            [ean.data, status, user.email, note, user.email, run?.runId ?? null]
          );
          await client.query(
            `INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, rule_id)
             VALUES ($1, 'REVIEW_UPDATED', 'review.status', $2, $3, $4, $5, $6, $7, $8)`,
            [
              ean.data,
              previous,
              status,
              note,
              user.email,
              user.id,
              reasonCode ?? null,
              suggestionId ? `suggestion:${suggestionId}` : null,
            ]
          );
          if (suggestionId) {
            await client.query(
              `INSERT INTO ${S}.audit_event
                 (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code,
                  rule_id, object_kind, object_id)
               VALUES ($1, 'RULE_SUGGESTED', 'rule.suggestion', NULL, $2, $3, $4, $5, $6, $7, 'RULE_SUGGESTION', $8)`,
              [
                ean.data,
                suggestRule?.scope,
                note,
                user.email,
                user.id,
                reasonCode ?? null,
                `suggestion:${suggestionId}`,
                suggestionId,
              ]
            );
          }
          return { row: { ...result.rows[0], ...(suggestionId ? { ruleSuggestionId: suggestionId } : {}) } };
        });
        if (saved.problem === 'INVALID_REVIEW') {
          sendError(res, 400, 'INVALID_REVIEW');
          return;
        }
        if (saved.problem === 'BLOCKED') {
          sendConflict(res, 'BLOCKED', saved.conflict, { blockers: saved.blockers });
          return;
        }
        if (saved.problem) {
          sendConflict(res, saved.problem, saved.conflict);
          return;
        }
        res.json(saved.row);
      } catch (error) {
        console.error('Failed to update review', error);
        sendError(res, 500, 'REVIEW_SAVE_FAILED');
      }
    });

    // Everything the review screen shows about one product, in one read: the decision, the attributes with their
    // criticality and check state, what blocks an approval, the reasons a rejection can give, the published run.
    app.get('/api/products/:ean/review', async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) {
        sendError(res, 400, 'INVALID_EAN');
        return;
      }
      const user = reviewer(req);
      try {
        const run = await currentRun(appkit.lakebase, results, ean.data);
        const [review, lastEvent, computed, published] = await Promise.all([
          appkit.lakebase.query(
            `SELECT product_ean, status, assignee, notes, updated_by, updated_at, run_id
             FROM ${S}.product_review WHERE product_ean = $1`,
            [ean.data]
          ),
          appkit.lakebase.query(lastEventQuery(S), [ean.data]),
          computeBlockers(appkit.lakebase, schemas, ean.data, run, { approver: user?.email ?? '', policy }),
          publishedRun(ean.data),
        ]);
        const row = review.rows[0];
        const runId = typeof row?.run_id === 'string' ? row.run_id : null;
        const at = row?.updated_at instanceof Date || typeof row?.updated_at === 'string' ? row.updated_at : null;
        res.json({
          ean: ean.data,
          runId: run?.runId ?? null,
          review: row ? { ...row, applies: decisionApplies({ runId, at }, run) } : null,
          attributes: computed.facts.attributes,
          blockers: computed.blockers,
          lastEventId: lastEventOf(lastEvent.rows),
          currentUser: user?.email ?? null,
          publishedRunId: published?.runId ?? null,
          reasons: REJECT_REASONS,
        });
      } catch (error) {
        console.error('Failed to load the review bundle', error);
        sendError(res, 500, 'REVIEW_LOAD_FAILED');
      }
    });

    // What changed since the retailer's version: the edits made after the last publication, one line per attribute.
    app.get('/api/products/:ean/published-diff', async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      if (!ean.success) {
        sendError(res, 400, 'INVALID_EAN');
        return;
      }
      try {
        const [run, published] = await Promise.all([
          currentRun(appkit.lakebase, results, ean.data),
          publishedRun(ean.data),
        ]);
        if (!published) {
          res.json({
            publishedRunId: null,
            publishedAt: null,
            currentRunId: run?.runId ?? null,
            runChanged: false,
            changes: [],
          });
          return;
        }
        const events = await appkit.lakebase.query(
          `SELECT id::text AS id, event_type, field_key, before_value, after_value, actor, created_at
           FROM ${S}.audit_event
           WHERE product_ean = $1 AND event_type IN ('ATTRIBUTE_OVERRIDDEN', 'ATTRIBUTE_OVERRIDE_REMOVED')
             AND created_at > (SELECT published_at FROM ${results}.publication WHERE ean = $1)
           ORDER BY audit_event.id`, // the number, not the text output column of the same name
          [ean.data]
        );
        const ai = run
          ? await appkit.lakebase.query(
              `SELECT attribute_code, attribute_value FROM ${results}.product_attribute WHERE ean = $1 AND run_id = $2`,
              [ean.data, run.runId]
            )
          : { rows: [] };
        const aiValue = new Map(
          ai.rows.map((row) => [String(row.attribute_code), (row.attribute_value as string | null) ?? null])
        );
        const changes = new Map<
          string,
          { attribute: string; before: string | null; after: string | null; by: string; at: unknown; eventId: string }
        >();
        for (const event of events.rows) {
          const attribute = String(event.field_key).replace(/^attribute\./, '');
          const before = (event.before_value as string | null) ?? aiValue.get(attribute) ?? null;
          const after =
            event.event_type === 'ATTRIBUTE_OVERRIDE_REMOVED'
              ? (aiValue.get(attribute) ?? null)
              : (event.after_value as string | null);
          const first = changes.get(attribute);
          changes.set(attribute, {
            attribute,
            before: first ? first.before : before,
            after,
            by: String(event.actor),
            at: event.created_at instanceof Date ? event.created_at.toISOString() : event.created_at,
            eventId: String(event.id),
          });
        }
        res.json({
          publishedRunId: published.runId,
          publishedAt: published.at instanceof Date ? published.at.toISOString() : published.at,
          currentRunId: run?.runId ?? null,
          runChanged: published.runId !== (run?.runId ?? null),
          changes: [...changes.values()].filter((change) => change.before !== change.after),
        });
      } catch (error) {
        console.error('Failed to load the published diff', error);
        sendError(res, 500, 'REVIEW_LOAD_FAILED');
      }
    });

    // What the app shell shows: how many products are owed a decision, and where to resume.
    app.get('/api/review/queue/summary', async (req, res) => {
      const user = reviewer(req);
      try {
        const query = (await queries()).get('review_queue_summary');
        if (!query) {
          sendError(res, 404, 'LAKEBASE_QUERY_UNAVAILABLE');
          return;
        }
        const values = query.parameters.map((name) => (name === 'email' ? (user?.email ?? '') : ''));
        const [row] = await runLakebaseQuery(appkit.lakebase, query, values);
        const total = Number(row?.total ?? 0);
        const resume =
          row && typeof row.ean === 'string'
            ? {
                ean: row.ean,
                title: typeof row.display_title === 'string' ? row.display_title : null,
                position: Number(row.position),
                total,
              }
            : null;
        res.json({ total, resume });
      } catch (error) {
        console.error('Failed to read the review queue', error);
        sendError(res, 500, 'REVIEW_LOAD_FAILED');
      }
    });
  });

  /**
   * When the current result was written, as SQL: compared inside the database, at its own (microsecond) precision. A
   * timestamp read into a JavaScript Date keeps milliseconds only, so binding it back would count an event that came
   * microseconds before it, in the same millisecond, as after it. Null (nothing matches) before the product has a result.
   */
  function resultSince(current: CurrentRun | undefined): string {
    return current
      ? `(SELECT created_at AT TIME ZONE 'UTC' FROM ${results}.product_enrichment WHERE ean = $1)`
      : 'NULL::timestamptz';
  }

  /**
   * The version the retailer sees: the publication marker of the product, when the publish job has written one. `at` is
   * for display only (a Date, milliseconds): never compare it, compare in SQL.
   */
  async function publishedRun(ean: string): Promise<{ runId: string; at: Date | string } | undefined> {
    const table = `${results}.publication`;
    const exists = await appkit.lakebase.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table]);
    if (exists.rows[0]?.exists !== true) return undefined;
    const found = await appkit.lakebase.query(`SELECT run_id, published_at FROM ${table} WHERE ean = $1`, [ean]);
    const row = found.rows[0];
    if (!row || typeof row.run_id !== 'string') return undefined;
    return { runId: row.run_id, at: row.published_at as Date | string };
  }
}
