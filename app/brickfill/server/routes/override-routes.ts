import { z } from 'zod';
import { sendError } from '../http-errors';
import { requireCapability } from '../authz';
import { reviewer } from '../identity';
import { withLock } from '../lakebase-lock';
import { AttributeCode, ManualEvidenceBody, ProductEan } from '../manual-evidence';
import { evidenceParams, isUniqueViolation, productKey, reopenApproval, type ReviewContext } from './review-common';

// Every human edit must carry its own evidence (AGENTS.md: no fact without evidence).
const AttributeOverrideBody = z.object({
  attributeCode: AttributeCode,
  attributeName: z.string().min(1).max(300),
  value: z.string().min(1).max(4000),
  reason: z.string().min(3).max(2000),
  evidence: ManualEvidenceBody,
});

/** Human edits of an attribute value, each with the evidence that supports it. */
export function setupOverrideRoutes(context: ReviewContext) {
  const { appkit, schemaName, S, verifiedScreenshot, productHasAttribute } = context;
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
        const screenshot = await verifiedScreenshot(body.data.evidence, ean.data, body.data.attributeCode);
        if (!screenshot.ok) {
          sendError(res, 400, 'INVALID_SCREENSHOT');
          return;
        }
        // The edit replaces the active one, with its evidence and audit event, in one transaction under the
        // product's lock, and reopens an approval. Deactivating comes first, in its own statement: the sub-statements
        // of one WITH run in no guaranteed order, and the unique index allows a single active edit at any moment.
        const result = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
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
              ...evidenceParams(body.data.evidence, screenshot.screenshot),
              user.id,
              previous.rows[0]?.value ?? null,
            ]
          );
          await reopenApproval(client, S, ean.data, user);
          return saved;
        });
        res.status(201).json(result.rows[0]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          sendError(res, 409, 'OVERRIDE_CONFLICT');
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
  });
}
