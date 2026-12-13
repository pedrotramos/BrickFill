import { z } from 'zod';
import { requireCapability } from '../authz';
import { criticalityOfAttribute } from '../blockers';
import { checkEdit, loadEditorialRules } from '../evidence-rules';
import { ERROR_MESSAGES, sendError } from '../http-errors';
import { reviewer } from '../identity';
import { withLock } from '../lakebase-lock';
import { AttributeCode, ManualEvidenceBody, ProductEan } from '../manual-evidence';
import { currentRun } from '../review-decision';
import {
  evidenceParams,
  isUniqueViolation,
  lastEventOf,
  lastEventQuery,
  productKey,
  readConflict,
  reopenApproval,
  sendConflict,
  type ReviewContext,
} from './review-common';

// What an edit must bring depends on the attribute's criticality (evidence-rules.ts): the evidence is optional here,
// and the route refuses the edit that lacks what its class demands (AGENTS.md: no fact without evidence).
const AttributeOverrideBody = z.object({
  attributeCode: AttributeCode,
  attributeName: z.string().min(1).max(300),
  value: z.string().min(1).max(4000),
  reason: z.string().min(3).max(2000),
  evidence: ManualEvidenceBody.optional(),
  /**
   * The latest event the editor showed (null: none yet). Optional for API clients: left out, the edit is not checked
   * against it. Sent, a newer event means the product changed meanwhile and the edit is refused with a 409.
   */
  expectedEventId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .nullable()
    .optional()
    .transform((value) => (value === undefined ? undefined : value === null ? null : String(value))),
});

const AttributeCheckBody = z.object({
  state: z.enum(['ACCEPTED', 'EDITED', 'CLEARED']),
  /** The latest event the page showed: a newer one means the product changed meanwhile. */
  expectedEventId: z
    .union([z.string().regex(/^\d{1,19}$/), z.number().int().nonnegative()])
    .nullable()
    .optional()
    .transform((value) => (value === null || value === undefined ? null : String(value))),
  runId: z.string().max(100).nullable().optional(),
  /** Why: required to clear a value, optional otherwise; read by hand below so every bad shape gets the same answer. */
  reason: z.unknown().optional(),
});

/** The reason of a check, as the audit trail keeps it: 3 to 500 characters once trimmed. */
const CHECK_REASON_MIN = 3;
const CHECK_REASON_MAX = 500;
function checkReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reason = value.trim();
  return reason.length >= CHECK_REASON_MIN && reason.length <= CHECK_REASON_MAX ? reason : null;
}

/** Human edits of an attribute value, each with the evidence that supports it. */
export function setupOverrideRoutes(context: ReviewContext) {
  const { appkit, schemaName, S, results, verifiedScreenshot, productHasAttribute } = context;
  const schemas = { S, results };
  const mayAct = requireCapability('review.act');
  appkit.server.extend((app) => {
    app.post('/api/products/:ean/attribute-overrides', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const body = AttributeOverrideBody.safeParse(req.body);
      if (!ean.success || !body.success) {
        sendError(res, 400, 'INVALID_ATTRIBUTE_OVERRIDE');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        if (!(await productHasAttribute(ean.data, body.data.attributeCode))) {
          sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
          return;
        }
        const evidence = body.data.evidence;
        const screenshot = evidence
          ? await verifiedScreenshot(evidence, ean.data, body.data.attributeCode)
          : { ok: true as const, screenshot: undefined };
        if (!screenshot.ok) {
          sendError(res, 400, 'INVALID_SCREENSHOT');
          return;
        }
        // What the edit must bring depends on the attribute's criticality (design 4.7).
        const { criticality, contentProfile } = await criticalityOfAttribute(
          appkit.lakebase,
          schemas,
          ean.data,
          body.data.attributeCode
        );
        const refusal = checkEdit(
          criticality,
          { value: body.data.value, reason: body.data.reason, evidence },
          loadEditorialRules(contentProfile ?? 'default')
        );
        if (refusal) {
          if (refusal.code === 'EDITORIAL_RULE_FAILED') {
            res.status(400).json({ code: refusal.code, error: ERROR_MESSAGES[refusal.code], rules: refusal.rules });
          } else {
            sendError(res, 400, refusal.code);
          }
          return;
        }
        // The edit replaces the active one, with its evidence and audit event, in one transaction under the
        // product's lock, and reopens an approval. Deactivating comes first, in its own statement: the sub-statements
        // of one WITH run in no guaranteed order, and the unique index allows a single active edit at any moment.
        const result = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          if (body.data.expectedEventId !== undefined) {
            const lastEventId = lastEventOf((await client.query(lastEventQuery(S), [ean.data])).rows);
            if (body.data.expectedEventId !== lastEventId) {
              return { conflict: await readConflict(client, S, ean.data, body.data.expectedEventId), saved: null };
            }
          }
          const previous = await client.query(
            `UPDATE ${S}.attribute_override SET active = FALSE
             WHERE product_ean = $1 AND attribute_code = $2 AND active = TRUE
             RETURNING value`,
            [ean.data, body.data.attributeCode]
          );
          const saved = await client.query(
            `WITH inserted AS (
               INSERT INTO ${S}.attribute_override
                 (product_ean, attribute_code, attribute_name, value, reason, active, created_by)
               VALUES ($1, $2, $3, $4, $5, TRUE, $6)
               RETURNING id, attribute_code, attribute_name, value, reason, created_by, created_at
             ), evidence AS (
               INSERT INTO ${S}.attribute_evidence
                 (product_ean, attribute_code, attribute_name, override_id, source_url, excerpt, note,
                  screenshot_path, screenshot_sha256, content_type, created_by)
               SELECT $1, $2, $3, id, $7::text, $8::text, $9::text, $10::text, $11::text, $12::text, $6
               FROM inserted
               WHERE $15::boolean
               RETURNING id
             ), audit AS (
               INSERT INTO ${S}.audit_event
                 (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
               VALUES ($1, 'ATTRIBUTE_OVERRIDDEN', 'attribute.' || $2::text, $14::text, $4, $5, $6, $13)
             )
             SELECT inserted.*, (SELECT id FROM evidence) AS evidence_id FROM inserted`,
            [
              ean.data,
              body.data.attributeCode,
              body.data.attributeName,
              body.data.value,
              body.data.reason,
              user.email,
              ...(evidence ? evidenceParams(evidence, screenshot.screenshot) : Array(6).fill(null)),
              user.id,
              previous.rows[0]?.value ?? null,
              Boolean(evidence),
            ]
          );
          await reopenApproval(client, S, ean.data, user);
          return { conflict: null, saved };
        });
        if (!result.saved) {
          sendConflict(res, 'REVIEW_STALE', result.conflict);
          return;
        }
        res.status(201).json(result.saved.rows[0]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          const conflict = await readConflict(appkit.lakebase, S, ean.data, undefined);
          sendConflict(res, 'OVERRIDE_CONFLICT', conflict);
          return;
        }
        console.error('Failed to create attribute override', error);
        sendError(res, 500, 'OVERRIDE_SAVE_FAILED');
      }
    });

    app.delete('/api/products/:ean/attribute-overrides/:attributeCode', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const attributeCode = AttributeCode.safeParse(req.params.attributeCode);
      if (!ean.success || !attributeCode.success) {
        sendError(res, 400, 'INVALID_ATTRIBUTE');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        const result = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          const removed = await client.query(
            `WITH removed AS (
               UPDATE ${S}.attribute_override
               SET active = FALSE
               WHERE product_ean = $1 AND attribute_code = $2 AND active = TRUE
               RETURNING value
             ), audit AS (
               INSERT INTO ${S}.audit_event
                 (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
               SELECT $1, 'ATTRIBUTE_OVERRIDE_REMOVED', $3, value, NULL, $4, $5, $6
               FROM removed
             )
             SELECT value AS removed_value FROM removed`,
            [
              ean.data,
              attributeCode.data,
              `attribute.${attributeCode.data}`,
              'Edit removed by the user; original AI value restored.',
              user.email,
              user.id,
            ]
          );
          if (removed.rows.length) await reopenApproval(client, S, ean.data, user);
          return removed;
        });
        if (!result.rows.length) {
          sendError(res, 404, 'NO_ACTIVE_OVERRIDE');
          return;
        }
        res.status(204).send();
      } catch (error) {
        console.error('Failed to remove attribute override', error);
        sendError(res, 500, 'OVERRIDE_RESTORE_FAILED');
      }
    });

    // A reviewer's check of the AI value of an attribute on the current run: accepted, edited or cleared. The state is
    // written with its audit event under the product's lock; it does not reopen an approval (it changes no content).
    app.put('/api/products/:ean/attributes/:attributeCode/check', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const attributeCode = AttributeCode.safeParse(req.params.attributeCode);
      const body = AttributeCheckBody.safeParse(req.body);
      if (!ean.success || !attributeCode.success || !body.success) {
        sendError(res, 400, ean.success && attributeCode.success ? 'INVALID_CHECK' : 'INVALID_PRODUCT_OR_ATTRIBUTE');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      // Clearing a value says why (it takes the value out of the publication); a reason given with another state is
      // optional but must still be well formed.
      const reason = checkReason(body.data.reason);
      const reasonGiven = body.data.reason !== undefined && body.data.reason !== null;
      if (body.data.state === 'CLEARED' && !reason) {
        sendError(res, 400, 'REASON_REQUIRED');
        return;
      }
      if (body.data.state !== 'CLEARED' && reasonGiven && !reason) {
        sendError(res, 400, 'INVALID_CHECK');
        return;
      }
      try {
        if (!(await productHasAttribute(ean.data, attributeCode.data))) {
          sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
          return;
        }
        const saved = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          const run = await currentRun(client, results, ean.data);
          const lastEventId = lastEventOf((await client.query(lastEventQuery(S), [ean.data])).rows);
          const stale =
            body.data.expectedEventId !== lastEventId || (body.data.runId != null && body.data.runId !== run?.runId);
          if (stale || !run) {
            return {
              problem: 'REVIEW_STALE' as const,
              conflict: await readConflict(client, S, ean.data, body.data.expectedEventId),
            };
          }
          if (body.data.state === 'EDITED') {
            const edit = await client.query(
              `SELECT 1 FROM ${S}.attribute_override WHERE product_ean = $1 AND attribute_code = $2 AND active = TRUE`,
              [ean.data, attributeCode.data]
            );
            if (!edit.rows.length) return { problem: 'INVALID_CHECK' as const };
          }
          const previous = await client.query(
            `SELECT state FROM ${S}.attribute_check WHERE product_ean = $1 AND run_id = $2 AND attribute_code = $3`,
            [ean.data, run.runId, attributeCode.data]
          );
          const event = await client.query(
            `INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, run_id)
             VALUES ($1, 'ATTRIBUTE_CHECKED', $2, $3, $4, $8, $5, $6, $7)
             RETURNING id::text AS id`,
            [
              ean.data,
              `attribute.${attributeCode.data}`,
              previous.rows[0]?.state ?? null,
              body.data.state,
              user.email,
              user.id,
              run.runId,
              reason,
            ]
          );
          const eventId = String(event.rows[0]?.id);
          const row = await client.query(
            `INSERT INTO ${S}.attribute_check (product_ean, run_id, attribute_code, state, by_user, at, event_id)
             VALUES ($1, $2, $3, $4, $5, NOW(), $6::bigint)
             ON CONFLICT (product_ean, run_id, attribute_code) DO UPDATE SET
               state = EXCLUDED.state, by_user = EXCLUDED.by_user, at = NOW(), event_id = EXCLUDED.event_id
             RETURNING at`,
            [ean.data, run.runId, attributeCode.data, body.data.state, user.email, eventId]
          );
          return {
            row: {
              productEan: ean.data,
              attributeCode: attributeCode.data,
              runId: run.runId,
              state: body.data.state,
              by: user.email,
              at: row.rows[0]?.at instanceof Date ? row.rows[0].at.toISOString() : row.rows[0]?.at,
              eventId,
            },
          };
        });
        if (saved.problem === 'INVALID_CHECK') {
          sendError(res, 400, 'INVALID_CHECK');
          return;
        }
        if (saved.problem) {
          sendConflict(res, saved.problem, saved.conflict);
          return;
        }
        res.json(saved.row);
      } catch (error) {
        console.error('Failed to save the attribute check', error);
        sendError(res, 500, 'REVIEW_SAVE_FAILED');
      }
    });
  });
}
