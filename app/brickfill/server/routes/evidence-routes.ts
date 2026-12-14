import { z } from 'zod';
import { ERROR_MESSAGES, isErrorCode, sendError } from '../http-errors';
import { requireCapability } from '../authz';
import { reviewer } from '../identity';
import { withLock } from '../lakebase-lock';
import {
  AttributeCode,
  MAX_SCREENSHOT_BYTES,
  ManualEvidenceBody,
  ProductEan,
  contentTypeOf,
  detectImage,
  manualScreenshotPath,
  sha256,
} from '../manual-evidence';
import { currentRun } from '../review-decision';
import {
  RunId,
  evidenceParams,
  productKey,
  readBody,
  readConflict,
  reopenApproval,
  sendConflict,
  type ReviewContext,
} from './review-common';

const AttributeEvidenceBody = ManualEvidenceBody.and(
  z.object({ attributeName: z.string().min(1).max(300), runId: RunId })
);
const EvidenceId = z.coerce.number().int().positive();

/** Manual evidence: the screenshot upload, attaching evidence to a value and removing it. */
export function setupEvidenceRoutes(context: ReviewContext) {
  const { appkit, schemaName, S, results, manualEvidence, verifiedScreenshot, productHasAttribute } = context;
  const mayAct = requireCapability('review.act');
  appkit.server.extend((app) => {
    // Step 1 of attaching a screenshot: the raw image is validated by its bytes and stored at a server-generated,
    // content-addressed path. The returned path is then referenced by an evidence or an edit.
    app.post('/api/products/:ean/attributes/:attributeCode/evidence-files', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const attributeCode = AttributeCode.safeParse(req.params.attributeCode);
      if (!ean.success || !attributeCode.success || !manualEvidence.root) {
        sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
        return;
      }
      if (!reviewer(req)) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        if (!(await productHasAttribute(ean.data, attributeCode.data))) {
          sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
          return;
        }
        const content = await readBody(req, MAX_SCREENSHOT_BYTES);
        if (!content) {
          sendError(res, 413, 'SCREENSHOT_TOO_LARGE');
          return;
        }
        const extension = detectImage(content);
        if (!extension) {
          sendError(res, 415, 'UNSUPPORTED_IMAGE_TYPE');
          return;
        }
        const digest = sha256(content);
        const path = manualScreenshotPath(manualEvidence.root, ean.data, attributeCode.data, digest, extension);
        const volume = manualEvidence.volume();
        if (!(await volume.exists(path))) await volume.upload(path, content, { overwrite: false });
        res.status(201).json({ path, sha256: digest, contentType: contentTypeOf(extension) });
      } catch (error) {
        console.error('Failed to store manual evidence screenshot', error);
        sendError(res, 500, 'SCREENSHOT_SAVE_FAILED');
      }
    });

    // Attach manual evidence to the current value of an attribute (the active edit, or the AI value).
    app.post('/api/products/:ean/attributes/:attributeCode/evidence', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const attributeCode = AttributeCode.safeParse(req.params.attributeCode);
      const body = AttributeEvidenceBody.safeParse(req.body);
      if (!ean.success || !attributeCode.success || !body.success) {
        if (body.success) {
          sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
          return;
        }
        // The evidence refinements carry an error code as their message (manual-evidence.ts).
        const issue = body.error.issues[0]?.message;
        if (isErrorCode(issue)) sendError(res, 400, issue);
        else sendError(res, 400, 'INVALID_EVIDENCE', issue ?? ERROR_MESSAGES.INVALID_EVIDENCE);
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        if (!(await productHasAttribute(ean.data, attributeCode.data))) {
          sendError(res, 400, 'INVALID_PRODUCT_OR_ATTRIBUTE');
          return;
        }
        const screenshot = await verifiedScreenshot(body.data, ean.data, attributeCode.data);
        if (!screenshot.ok) {
          sendError(res, 400, 'INVALID_SCREENSHOT');
          return;
        }
        // Under the product's lock, so the evidence is linked to the edit that is active when it is saved, or to the
        // AI value of the run the reviewer saw; it reopens an approval.
        const result = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          const active = await client.query(
            `SELECT id FROM ${S}.attribute_override
             WHERE product_ean = $1 AND attribute_code = $2 AND active = TRUE
             ORDER BY created_at DESC LIMIT 1`,
            [ean.data, attributeCode.data]
          );
          const overrideId = active.rows[0]?.id ?? null;
          const run = overrideId === null ? await currentRun(client, results, ean.data) : undefined;
          // evidence of the AI value supports the value of the run the page showed
          if (overrideId === null && body.data.runId !== (run?.runId ?? null)) {
            return { problem: 'REVIEW_STALE' as const };
          }
          const inserted = await client.query(
            `WITH inserted AS (
             INSERT INTO ${S}.attribute_evidence
               (product_ean, attribute_code, attribute_name, override_id, source_url, excerpt, note,
                screenshot_path, screenshot_sha256, content_type, created_by, run_id)
             VALUES ($1, $2, $3, $12::bigint, $5::text, $6::text, $7::text, $8::text, $9::text, $10::text, $4,
                     $13::text)
             RETURNING id, attribute_code, attribute_name, override_id, source_url, excerpt, note, screenshot_path,
                       created_by, created_at
           ), audit AS (
             INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
             SELECT $1, 'EVIDENCE_ADDED', 'attribute.' || $2::text, NULL,
                    COALESCE(screenshot_path, source_url), note, $4, $11
             FROM inserted
           )
           SELECT * FROM inserted`,
            [
              ean.data,
              attributeCode.data,
              body.data.attributeName,
              user.email,
              ...evidenceParams(body.data, screenshot.screenshot),
              user.id,
              overrideId,
              run?.runId ?? null,
            ]
          );
          await reopenApproval(client, S, ean.data, user);
          return { row: inserted.rows[0] };
        });
        if (result.problem) {
          sendConflict(res, result.problem, await readConflict(appkit.lakebase, S, ean.data, undefined));
          return;
        }
        res.status(201).json(result.row);
      } catch (error) {
        console.error('Failed to add manual evidence', error);
        sendError(res, 500, 'EVIDENCE_SAVE_FAILED');
      }
    });

    // Remove (deactivate) manual evidence; the file and the row stay for the audit trail.
    app.delete('/api/products/:ean/attributes/:attributeCode/evidence/:evidenceId', mayAct, async (req, res) => {
      const ean = ProductEan.safeParse(req.params.ean);
      const attributeCode = AttributeCode.safeParse(req.params.attributeCode);
      const evidenceId = EvidenceId.safeParse(req.params.evidenceId);
      if (!ean.success || !attributeCode.success || !evidenceId.success) {
        sendError(res, 400, 'INVALID_EVIDENCE');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        // Under the product's lock: two removals at the same time cannot leave an edit without evidence.
        const result = await withLock(appkit.lakebase.pool, productKey(schemaName, ean.data), async (client) => {
          const removal = await client.query(
            `WITH target AS (
             SELECT e.id, e.override_id, COALESCE(e.screenshot_path, e.source_url) AS reference,
                    (o.id IS NOT NULL AND (
                       SELECT COUNT(*) FROM ${S}.attribute_evidence s
                       WHERE s.override_id = o.id AND s.active = TRUE
                     ) <= 1) AS last_of_edit
             FROM ${S}.attribute_evidence e
             LEFT JOIN ${S}.attribute_override o ON o.id = e.override_id AND o.active = TRUE
             WHERE e.id = $3 AND e.product_ean = $1 AND e.attribute_code = $2 AND e.active = TRUE
           ), removed AS (
             UPDATE ${S}.attribute_evidence e
             SET active = FALSE, removed_by = $4, removed_at = NOW()
             FROM target
             WHERE e.id = target.id AND NOT target.last_of_edit
             RETURNING e.id
           ), audit AS (
             INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
             SELECT $1, 'EVIDENCE_REMOVED', 'attribute.' || $2::text, target.reference, NULL,
                    'Evidence removed by the user.', $4, $5
             FROM target JOIN removed ON removed.id = target.id
           )
           SELECT target.last_of_edit, (SELECT COUNT(*) FROM removed) AS removed FROM target`,
            [ean.data, attributeCode.data, evidenceId.data, user.email, user.id]
          );
          if (Number(removal.rows[0]?.removed ?? 0) > 0) await reopenApproval(client, S, ean.data, user);
          return removal;
        });
        const row = result.rows[0];
        if (!row) {
          sendError(res, 404, 'EVIDENCE_NOT_FOUND');
          return;
        }
        if (row.last_of_edit === true) {
          sendConflict(res, 'LAST_EVIDENCE', await readConflict(appkit.lakebase, S, ean.data, undefined));
          return;
        }
        res.status(204).send();
      } catch (error) {
        console.error('Failed to remove manual evidence', error);
        sendError(res, 500, 'EVIDENCE_REMOVE_FAILED');
      }
    });
  });
}
