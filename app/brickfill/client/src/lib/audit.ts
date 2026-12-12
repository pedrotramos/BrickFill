import { z } from 'zod';
import { api } from './api/client';

/*
 * The audit log as the screen needs it (ui-spec §4.11): the view in the URL, the query it makes, the tolerant parse of
 * a page, and what a row says and expands to. Pure, so it is tested without a browser. The server decides everything
 * else (who may export, what an event means); nothing here derives a workflow state.
 */

export const ACTOR_FILTERS = ['ALL', 'PERSON', 'AI', 'SYSTEM'] as const;
export type ActorFilter = (typeof ACTOR_FILTERS)[number];
export type ActorType = Exclude<ActorFilter, 'ALL'>;

export interface AuditView {
  actor: ActorFilter;
  q: string;
  /** `YYYY-MM-DD`, inclusive, or ''. */
  from: string;
  /** `YYYY-MM-DD`, inclusive, or ''. */
  to: string;
  /** An event code such as `REVIEW_UPDATED`, or ''. */
  action: string;
}

export const DEFAULT_AUDIT_VIEW: AuditView = { actor: 'ALL', q: '', from: '', to: '', action: '' };

export const MAX_QUERY = 200;
const ACTION = /^[A-Z][A-Z0-9_]{0,63}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const EVENT_ID = /^[asrj]:\d{1,19}(?::end)?$/;

/** A calendar day that exists. */
function day(value: string | null): string {
  const match = value ? DAY.exec(value) : null;
  if (!match) return '';
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? value! : '';
}

/** The view a URL describes; anything unknown or malformed falls back to the default instead of failing. */
export function parseAuditSearch(params: URLSearchParams): AuditView {
  const actor = params.get('actor');
  return {
    actor: (ACTOR_FILTERS as readonly string[]).includes(actor ?? '') ? (actor as ActorFilter) : 'ALL',
    q: (params.get('q') ?? '').trim().slice(0, MAX_QUERY),
    from: day(params.get('from')),
    to: day(params.get('to')),
    action: ACTION.test(params.get('action') ?? '') ? params.get('action')! : '',
  };
}

/** The query string of a view, defaults left out so a link stays short. */
export function serializeAuditView(view: AuditView): string {
  const params = new URLSearchParams();
  if (view.actor !== 'ALL') params.set('actor', view.actor);
  if (view.q) params.set('q', view.q);
  if (view.from) params.set('from', view.from);
  if (view.to) params.set('to', view.to);
  if (view.action) params.set('action', view.action);
  return params.toString();
}

/** How many filters narrow the list (the actor chips are a view of their own, not counted). */
export function activeAuditFilters(view: AuditView): number {
  return [view.q, view.from, view.to, view.action].filter(Boolean).length;
}

/** The last day of a range is inclusive on screen and exclusive on the server: the next day. */
function nextDay(value: string): string {
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The query of `GET /api/audit` (and of the export, without a cursor) for a view. */
export function auditApiQuery(view: AuditView, cursor?: string | null): string {
  const params = new URLSearchParams();
  if (view.actor !== 'ALL') params.set('actorType', view.actor);
  if (view.q) params.set('q', view.q);
  if (view.from) params.set('from', view.from);
  if (view.to) params.set('to', nextDay(view.to));
  if (view.action) params.set('action', view.action);
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export type ExportFormat = 'csv' | 'jsonl';

export function auditExportPath(view: AuditView, format: ExportFormat): string {
  const params = new URLSearchParams(auditApiQuery(view));
  params.set('format', format);
  return `/api/audit/export?${params.toString()}`;
}

/** `a:12`, `s:7`, `r:3:end`: the ids the log gives its events. */
export function isEventId(text: string): boolean {
  return EVENT_ID.test(text);
}

// --- the page ----------------------------------------------------------------------------------------------------

const text = z.string().nullable().catch(null);

const EventSchema = z.object({
  id: z.string().min(1),
  at: z.string().catch(''),
  actor: z
    .object({
      type: z.string().catch('SYSTEM'),
      name: z.string().catch(''),
    })
    .catch({ type: 'SYSTEM', name: '' }),
  action: z.string().catch(''),
  object: z.object({ kind: z.string().catch(''), id: text, label: text }).catch({ kind: '', id: null, label: null }),
  productEan: text,
  before: z.unknown().catch(null),
  after: z.unknown().catch(null),
  reason: text,
  reasonCode: text,
  runId: text,
  ruleId: text,
  sampleIds: z.array(z.string()).nullable().catch(null),
  requestId: text,
  source: z.string().catch(''),
});

export interface AuditEvent {
  id: string;
  at: string;
  actor: { type: ActorType; name: string };
  action: string;
  object: { kind: string; id: string | null; label: string | null };
  productEan: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
  reasonCode: string | null;
  runId: string | null;
  ruleId: string | null;
  sampleIds: string[] | null;
  requestId: string | null;
  source: string;
}

export interface AuditPage {
  events: AuditEvent[];
  nextCursor: string | null;
}

const asActor = (value: string): ActorType => (value === 'PERSON' || value === 'AI' ? value : 'SYSTEM');

/** A page as the server sent it: events that cannot be read are dropped; an unknown actor type is the system. */
export function parseAuditPage(payload: unknown): AuditPage {
  const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const events: AuditEvent[] = [];
  if (Array.isArray(body.events)) {
    for (const raw of body.events) {
      const parsed = EventSchema.safeParse(raw);
      if (!parsed.success) continue;
      events.push({ ...parsed.data, actor: { ...parsed.data.actor, type: asActor(parsed.data.actor.type) } });
    }
  }
  return { events, nextCursor: typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null };
}

const PageSchema = z.unknown().transform(parseAuditPage);

export const loadAuditPage = (view: AuditView, cursor: string | null, signal?: AbortSignal) => {
  const query = auditApiQuery(view, cursor);
  return api.request(`/api/audit${query ? `?${query}` : ''}`, PageSchema, {
    signal,
    fallbackKey: 'errors:AUDIT_LOAD_FAILED',
  });
};

// --- one event ----------------------------------------------------------------------------------------------------

/** `Shelf rearranged` for `SHELF_REARRANGED`. */
function humanize(code: string): string {
  const words = code.toLowerCase().replace(/_+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : '';
}

const KNOWN_ACTIONS = new Set([
  'REVIEW_UPDATED',
  'ATTRIBUTE_CHECKED',
  'ATTRIBUTE_OVERRIDDEN',
  'ATTRIBUTE_OVERRIDE_REMOVED',
  'TEAM_MEMBER_CHANGED',
  'TEAM_LIMITS_CHANGED',
  'BUDGET_ALERT',
  'SETTING_CHANGED',
  'ENRICHMENT_REQUESTED',
  'IMAGE_ORDER_CHANGED',
  'BATCH_APPROVED',
]);

export interface EventSentence {
  /** `audit:event.<ACTION>`; the sentence starts with the actor. */
  key: string;
  params: Record<string, string>;
}

const stateOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** What a row says: an i18n key and its parameters. The wording is in the locale files. */
export function describeEvent(event: AuditEvent): EventSentence {
  const params: Record<string, string> = {
    actor: event.actor.name,
    product: event.productEan ?? event.object.id ?? '',
    object: event.object.id ?? event.productEan ?? '',
    attribute: (event.object.label ?? '').replace(/^attribute\./, ''),
    field: humanize((event.object.label ?? '').replace(/^attribute\./, '')),
    state: stateOf(event.after),
  };
  if (KNOWN_ACTIONS.has(event.action)) return { key: `audit:event.${event.action}`, params };
  const end = /^ENRICHMENT_([A-Z]+)$/.exec(event.action);
  if (end) return { key: 'audit:event.ENRICHMENT_END', params: { ...params, state: end[1]! } };
  return { key: 'audit:event.UNKNOWN', params: { ...params, action: humanize(event.action) } };
}

export interface ImageRef {
  id: string;
  /** Only a same-origin `/api/` path is ever shown as a picture. */
  thumbUrl: string | null;
}

export type EventChange =
  | { kind: 'field'; field: string; before: unknown; after: unknown }
  | { kind: 'images'; before: ImageRef[]; after: ImageRef[] };

export interface EventDetails {
  changes: EventChange[];
  reason: string | null;
  reasonCode: string | null;
  runId: string | null;
  ruleId: string | null;
  sampleIds: string[];
}

const SAME_ORIGIN_THUMB = /^\/api\/[^\\\s]*$/;

function imageRefs(value: unknown): ImageRef[] | null {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { ids?: unknown }).ids)
      ? (value as { ids: unknown[] }).ids
      : null;
  if (!list) return null;
  const refs: ImageRef[] = [];
  for (const item of list) {
    if (typeof item === 'string' && item) refs.push({ id: item, thumbUrl: null });
    else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const { id, thumbUrl } = item as { id: string; thumbUrl?: unknown };
      refs.push({ id, thumbUrl: typeof thumbUrl === 'string' && SAME_ORIGIN_THUMB.test(thumbUrl) ? thumbUrl : null });
    }
  }
  return refs;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The log keeps values as text, so a document comes back as a JSON string: read it as the object or list it is. Text
 * that only looks like JSON stays text.
 */
function revive(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!/^[[{]/.test(text)) return value;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return value;
  }
}

/** What a row expands to: each field that moved (before → after), the order of photos, the reason, run, rule, sample. */
export function eventDetails(row: AuditEvent): EventDetails {
  const event = { ...row, before: revive(row.before), after: revive(row.after) };
  const changes: EventChange[] = [];
  const images = /^IMAGES?_/.test(event.action) ? [imageRefs(event.before), imageRefs(event.after)] : null;
  if (images && (images[0] || images[1])) {
    const [before, after] = [images[0] ?? [], images[1] ?? []];
    if (!same(before, after)) changes.push({ kind: 'images', before, after });
  } else if (isRecord(event.before) || isRecord(event.after)) {
    const before = isRecord(event.before) ? event.before : {};
    const after = isRecord(event.after) ? event.after : {};
    for (const field of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
      if (!same(before[field], after[field])) {
        changes.push({ kind: 'field', field, before: before[field] ?? null, after: after[field] ?? null });
      }
    }
  } else if ((event.before ?? null) !== null || (event.after ?? null) !== null) {
    if (!same(event.before, event.after)) {
      changes.push({
        kind: 'field',
        field: event.object.label ?? event.action,
        before: event.before ?? null,
        after: event.after ?? null,
      });
    }
  }
  return {
    changes,
    reason: event.reason,
    reasonCode: event.reasonCode,
    runId: event.runId,
    ruleId: event.ruleId,
    sampleIds: event.sampleIds ?? [],
  };
}

// --- who and what a row shows ------------------------------------------------------------------------------------

/** The part of an e-mail before the `@`; any other actor (a job, a seed) as it is. The full address goes in a title. */
export function personLabel(name: string): string {
  const at = name.indexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

/** `TO_CHECK` as "To check": the words of a code we have no label for. */
export function stateWords(code: string): string {
  const words = code.toLowerCase().replace(/_+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : '';
}

/**
 * Where a state code's label may live, in order: the workflow vocabulary every screen uses (the labels of
 * `WorkflowBadge`), the review statuses of the catalog, the attribute check states. The caller takes the first that
 * exists and falls back to `stateWords`.
 */
export function stateLabelKeys(code: string): string[] {
  return [`workflow:state.${code}`, `common:status.${code}`, `audit:checkState.${code}`];
}

/** Whether a field of an event holds a state code (and so is worded), as opposed to a product value like `USB`. */
export function isStateField(event: Pick<AuditEvent, 'action'>, field: string): boolean {
  return (
    event.action === 'ATTRIBUTE_CHECKED' || /^ENRICHMENT_/.test(event.action) || field === 'status' || field === 'state'
  );
}
