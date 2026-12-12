import { z } from 'zod';
import { readAppSchema } from '../app-config';
import { requireCapability } from '../authz';
import { readCriticality } from '../blockers';
import { CRITICALITIES, loadCriticalityRules } from '../evidence-rules';
import { ERROR_MESSAGES, sendError } from '../http-errors';
import { reviewer } from '../identity';
import { withLock } from '../lakebase-lock';
import { readResultsSchema } from '../lakebase-queries';
import type { AppKitWithLakebase } from './review-common';

/**
 * The review criticality of the attributes of a subcategory (design 4.7): the default the contract gives (a unit, or
 * the roles size and model, are CRITICAL) and the overrides a rules editor saves, each with a revision so two people
 * editing the same attribute never overwrite each other silently.
 */
const SubcategoryId = z.string().trim().min(1).max(200);
const AttributeId = z
  .string()
  .max(1000)
  .refine((value) => value.trim().length > 0);
const OverrideBody = z.object({
  /** null goes back to the default. */
  criticality: z.enum(CRITICALITIES).nullable(),
  /** The revision the editor saw: 0 when the attribute had no override yet. */
  expectedRevision: z.number().int().nonnegative(),
});

/** Audit rows of a rule change belong to no product; they carry this in the product column. */
const NO_PRODUCT = '*';

export async function setupCriticalityRoutes(appkit: AppKitWithLakebase) {
  const { name: schemaName, sql: S } = readAppSchema();
  const results = readResultsSchema();
  const schemas = { S, results };
  const mayEdit = requireCapability('rules.edit');

  appkit.server.extend((app) => {
    app.get('/api/criticality/:subcategoryId', async (req, res) => {
      const subcategoryId = SubcategoryId.safeParse(req.params.subcategoryId);
      if (!subcategoryId.success) {
        sendError(res, 400, 'INVALID_CRITICALITY');
        return;
      }
      const profile = typeof req.query.profile === 'string' ? req.query.profile : 'default';
      try {
        const attributes = await readCriticality(
          appkit.lakebase,
          schemas,
          subcategoryId.data,
          loadCriticalityRules(profile)
        );
        res.json({ subcategoryId: subcategoryId.data, attributes });
      } catch (error) {
        console.error('Failed to read the criticality', error);
        sendError(res, 500, 'REVIEW_LOAD_FAILED');
      }
    });

    app.put('/api/criticality/:subcategoryId/:attributeId', mayEdit, async (req, res) => {
      const subcategoryId = SubcategoryId.safeParse(req.params.subcategoryId);
      const attributeId = AttributeId.safeParse(req.params.attributeId);
      const body = OverrideBody.safeParse(req.body);
      if (!subcategoryId.success || !attributeId.success || !body.success) {
        sendError(res, 400, 'INVALID_CRITICALITY');
        return;
      }
      const user = reviewer(req);
      if (!user) {
        sendError(res, 401, 'UNIDENTIFIED_USER');
        return;
      }
      try {
        const key = `${schemaName}.criticality:${subcategoryId.data}/${attributeId.data}`;
        const saved = await withLock(appkit.lakebase.pool, key, async (client) => {
          const current = await client.query(
            `SELECT criticality, revision FROM ${S}.attribute_criticality_override
             WHERE subcategory_id = $1 AND attribute_id = $2`,
            [subcategoryId.data, attributeId.data]
          );
          const revision = Number(current.rows[0]?.revision ?? 0);
          if (revision !== body.data.expectedRevision) return { conflict: revision };
          const before = (current.rows[0]?.criticality as string | null | undefined) ?? null;
          const next = revision + 1;
          await client.query(
            `INSERT INTO ${S}.attribute_criticality_override
               (subcategory_id, attribute_id, criticality, revision, updated_by, updated_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (subcategory_id, attribute_id) DO UPDATE SET
               criticality = EXCLUDED.criticality, revision = EXCLUDED.revision,
               updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [subcategoryId.data, attributeId.data, body.data.criticality, next, user.email]
          );
          await client.query(
            `INSERT INTO ${S}.audit_event
               (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, object_kind, object_id)
             VALUES ($1, 'CRITICALITY_OVERRIDE_SET', 'criticality', $2, $3, NULL, $4, $5, 'ATTRIBUTE', $6)`,
            [
              NO_PRODUCT,
              before,
              body.data.criticality,
              user.email,
              user.id,
              `${subcategoryId.data}/${attributeId.data}`,
            ]
          );
          return { revision: next };
        });
        if (saved.conflict !== undefined) {
          res
            .status(409)
            .json({ code: 'RULE_CONFLICT', error: ERROR_MESSAGES.RULE_CONFLICT, currentRevision: saved.conflict });
          return;
        }
        res.json({
          subcategoryId: subcategoryId.data,
          attributeId: attributeId.data,
          criticality: body.data.criticality,
          revision: saved.revision,
        });
      } catch (error) {
        console.error('Failed to save the criticality override', error);
        sendError(res, 500, 'REVIEW_SAVE_FAILED');
      }
    });
  });
}
