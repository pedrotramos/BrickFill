import type { Reviewer } from '../identity';
import type { Queryable } from '../lakebase-lock';

/**
 * The audit events of the image API. Each statement spells its event type as a literal: server/workflow.test.ts scans the
 * sources for them, because the workflow state classifies every event the app writes (all of these reopen an approval).
 */
export type ImageEventType =
  | 'IMAGE_SET_SAVED'
  | 'IMAGE_REJECTED'
  | 'IMAGE_RESTORED'
  | 'IMAGE_RIGHTS_CHANGED'
  | 'IMAGE_UPLOADED';

export interface ImageEvent {
  type: ImageEventType;
  field: string;
  before: string | null;
  after: string | null;
  reason?: string | null;
  reasonCode?: string | null;
  objectKind: 'IMAGE' | 'IMAGE_SET';
  objectId: string;
  runId?: string | null;
}

// $1 product, $2 field, $3 before, $4 after, $5 reason, $6 actor, $7 actor id, $8 reason code, $9 object kind, $10 object id, $11 run
const statements = (S: string): Record<ImageEventType, string> => ({
  IMAGE_SET_SAVED: `INSERT INTO ${S}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, object_kind, object_id, run_id) VALUES ($1, 'IMAGE_SET_SAVED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  IMAGE_REJECTED: `INSERT INTO ${S}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, object_kind, object_id, run_id) VALUES ($1, 'IMAGE_REJECTED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  IMAGE_RESTORED: `INSERT INTO ${S}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, object_kind, object_id, run_id) VALUES ($1, 'IMAGE_RESTORED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  IMAGE_RIGHTS_CHANGED: `INSERT INTO ${S}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, object_kind, object_id, run_id) VALUES ($1, 'IMAGE_RIGHTS_CHANGED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  IMAGE_UPLOADED: `INSERT INTO ${S}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, object_kind, object_id, run_id) VALUES ($1, 'IMAGE_UPLOADED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
});

/** Writes one event in the caller's transaction and returns its id. */
export async function writeImageEvent(
  client: Queryable,
  S: string,
  user: Reviewer,
  ean: string,
  event: ImageEvent
): Promise<string> {
  const written = await client.query(statements(S)[event.type], [
    ean,
    event.field,
    event.before,
    event.after,
    event.reason ?? null,
    user.email,
    user.id,
    event.reasonCode ?? null,
    event.objectKind,
    event.objectId,
    event.runId ?? null,
  ]);
  return String(written.rows[0]!.id);
}
