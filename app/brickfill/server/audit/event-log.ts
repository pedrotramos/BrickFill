import { text, type Row } from '../settings-events';

/**
 * Reads of `<app schema>.event_log` (migration 040_events): one schema over product events, settings changes,
 * enrichment requests and, once BE-6 ships it, the job's run events. Newest first, paged by a cursor on (at, event_id).
 */

export const ACTOR_TYPES = ['PERSON', 'AI', 'SYSTEM'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const PAGE_SIZE = 50;

export interface AuditCursor {
  /** The event time in UTC with microseconds, as Postgres keeps it (a JS Date would drop them). */
  at: string;
  eventId: string;
}

export interface AuditFilters {
  actorType?: ActorType;
  q?: string;
  /** Inclusive. */
  from?: string;
  /** Exclusive. */
  to?: string;
  action?: string;
  objectKind?: string;
  objectId?: string;
  cursor?: AuditCursor;
}

const ACTION = /^[A-Z][A-Z0-9_]{0,63}$/;
const OBJECT = /^([A-Z][A-Z0-9_]{0,31})(?::(.{1,200}))?$/s;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const EVENT_ID = /^[asrj]:\d{1,19}(?::end)?$/;
const MAX_Q = 200;

/** A calendar date that exists, or a datetime with a zone. */
function isTime(value: string): boolean {
  const date = DATE.exec(value);
  if (date) {
    const [, y, m, d] = date.map(Number);
    const parsed = new Date(Date.UTC(y!, m! - 1, d!));
    return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m! - 1 && parsed.getUTCDate() === d;
  }
  return DATETIME.test(value) && !Number.isNaN(Date.parse(value));
}

export function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.eventId])).toString('base64url');
}

/** The position a client sent back, or null when it is not one we issued. */
export function decodeCursor(value: string): AuditCursor | null {
  if (!value || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [at, eventId] = parsed;
    if (typeof at !== 'string' || typeof eventId !== 'string') return null;
    if (!CURSOR_AT.test(at) || Number.isNaN(Date.parse(at)) || !EVENT_ID.test(eventId)) return null;
    return { at, eventId };
  } catch {
    return null;
  }
}

/** Validates the query string of GET /api/audit (and of the export). Unknown parameters are ignored. */
export function parseAuditFilters(query: Record<string, unknown>): { filters: AuditFilters } | { error: string } {
  const filters: AuditFilters = {};
  const single = (name: string): string | undefined | null => {
    const value = query[name];
    if (value === undefined) return undefined;
    return typeof value === 'string' ? value : null;
  };
  for (const name of ['actorType', 'q', 'from', 'to', 'action', 'object', 'cursor']) {
    if (single(name) === null) return { error: `${name} must be given once, as text` };
  }
  const actorType = single('actorType');
  if (actorType !== undefined) {
    if (!(ACTOR_TYPES as readonly string[]).includes(actorType!)) {
      return { error: `actorType must be one of ${ACTOR_TYPES.join(', ')}` };
    }
    filters.actorType = actorType as ActorType;
  }
  const q = single('q')?.trim();
  if (q) {
    if (q.length > MAX_Q) return { error: `q must be at most ${MAX_Q} characters` };
    filters.q = q;
  }
  for (const name of ['from', 'to'] as const) {
    const value = single(name);
    if (value === undefined) continue;
    if (!isTime(value!)) return { error: `${name} must be a date (YYYY-MM-DD) or a datetime with a time zone` };
    filters[name] = value!;
  }
  const action = single('action');
  if (action !== undefined) {
    if (!ACTION.test(action!)) return { error: 'action must be an event code such as REVIEW_UPDATED' };
    filters.action = action!;
  }
  const object = single('object');
  if (object !== undefined) {
    const match = OBJECT.exec(object!);
    if (!match) return { error: 'object must be KIND or KIND:id (id up to 200 characters)' };
    filters.objectKind = match[1]!;
    if (match[2] !== undefined) filters.objectId = match[2];
  }
  const cursor = single('cursor');
  if (cursor !== undefined) {
    const position = decodeCursor(cursor!);
    if (!position) return { error: 'cursor is not valid; start again from the first page' };
    filters.cursor = position;
  }
  return { filters };
}

const likeEscape = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * The page query: filters as parameters only, newest first, `limit` last. The cursor parameters come right before
 * the limit (the export pages with them).
 */
export function eventLogQuery(S: string, filters: AuditFilters, limit: number): { text: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.actorType) where.push(`actor_type = ${add(filters.actorType)}`);
  if (filters.action) where.push(`action = ${add(filters.action)}`);
  if (filters.objectKind) where.push(`object_kind = ${add(filters.objectKind)}`);
  if (filters.objectId !== undefined) where.push(`object_id = ${add(filters.objectId)}`);
  if (filters.from) where.push(`at >= ${add(filters.from)}::timestamptz`);
  if (filters.to) where.push(`at < ${add(filters.to)}::timestamptz`);
  if (filters.q) {
    where.push(
      `concat_ws(' ', event_id, actor, action, object_id, field_key, product_ean, reason, reason_code, run_id, rule_id) ` +
        `ILIKE ${add(`%${likeEscape(filters.q)}%`)} ESCAPE '\\'`
    );
  }
  if (filters.cursor) {
    where.push(`(at, event_id) < (${add(filters.cursor.at)}::timestamptz, ${add(filters.cursor.eventId)})`);
  }
  const text = `SELECT event_id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text,
         actor_type, actor, actor_id, action, object_kind, object_id, field_key, product_ean, before, after,
         reason, reason_code, run_id, rule_id, sample_ids, request_id, source
       FROM ${S}.event_log
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY at DESC, event_id DESC
       LIMIT ${add(limit)}`;
  return { text, params };
}

const list = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;

/** One row of the view in the shape of ui-spec 8 (the actor id stays server-side; the ADMIN export has it). */
export function auditEvent(row: Row) {
  return {
    id: text(row.event_id) ?? '',
    at: text(row.at_text) ?? '',
    actor: { type: (text(row.actor_type) ?? 'PERSON') as ActorType, name: text(row.actor) ?? '' },
    action: text(row.action) ?? '',
    object: { kind: text(row.object_kind) ?? '', id: text(row.object_id), label: text(row.field_key) },
    productEan: text(row.product_ean),
    before: row.before ?? null,
    after: row.after ?? null,
    reason: text(row.reason),
    reasonCode: text(row.reason_code),
    runId: text(row.run_id),
    ruleId: text(row.rule_id),
    sampleIds: list(row.sample_ids),
    requestId: text(row.request_id),
    source: text(row.source) ?? '',
  };
}

export type AuditEvent = ReturnType<typeof auditEvent>;
