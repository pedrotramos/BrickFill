import { z } from 'zod';
import { ApiError, errorText } from './api-errors';
import { api, ConflictError, type ConflictInfo } from './api/client';
import { dedupedRead } from './shared-reads';
import type { Blocker } from './workflow';

/*
 * What a reviewer decides on the workstation, as plain logic: the reject reasons, the request each decision sends, the
 * blockers beside a disabled Approve, the ten seconds of Undo, and what a refused save means. The server is the one
 * that decides (blockers, staleness, who may); this module only builds requests and says how to show the answers.
 */

/* ---- reject reasons (exactly the five of the server; Other needs a note) ---- */

export const REJECT_REASONS = [
  'SOURCE_OUTDATED',
  'WRONG_VARIANT',
  'VALUE_CONTRADICTS_SOURCE',
  'OUT_OF_EDITORIAL_STANDARD',
  'OTHER',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export function isRejectReason(value: unknown): value is RejectReason {
  return typeof value === 'string' && (REJECT_REASONS as readonly string[]).includes(value);
}

/** Notes of a rejection stay short on purpose (Parkinson): a long explanation belongs in a rule. */
export const NOTE_MAX_LENGTH = 280;

export interface RejectDraft {
  reason: RejectReason | null;
  note: string;
  /** Offer the reason as a rule for the product's subcategory (a draft in Rules, never applied by itself). */
  suggestRule: boolean;
}

export type RejectProblem = 'reason' | 'note' | 'tooLong';

/** What is still missing before a rejection can be sent; null when it can. */
export function rejectProblem(draft: RejectDraft): RejectProblem | null {
  if (!draft.reason) return 'reason';
  if (draft.note.length > NOTE_MAX_LENGTH) return 'tooLong';
  if (draft.reason === 'OTHER' && !draft.note.trim()) return 'note';
  return null;
}

/* The reason chosen for one product is offered again on the next one (WCAG 3.3.7 Redundant Entry). */
const REASON_STORAGE_KEY = 'brickfill.review.lastRejectReason';

interface TextStorage {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
}

export function rememberRejectReason(storage: TextStorage | null | undefined, reason: RejectReason): void {
  try {
    storage?.setItem(REASON_STORAGE_KEY, reason);
  } catch {
    // blocked storage: the reason is simply not offered again
  }
}

export function recallRejectReason(storage: TextStorage | null | undefined): RejectReason | null {
  try {
    const value = storage?.getItem(REASON_STORAGE_KEY);
    return isRejectReason(value) ? value : null;
  } catch {
    return null;
  }
}

/* ---- clearing a value (R): the reason goes to the audit trail, so it is asked for ---- */

/** Quick answers for the reason popover; the text is the person's to edit, the server keeps it as written. */
export const CLEAR_QUICK_REASONS = [
  'NOT_ON_SOURCE',
  'WRONG_VALUE',
  'WRONG_VARIANT',
  'CANNOT_VERIFY',
  'NOT_APPLICABLE',
] as const;
export type ClearQuickReason = (typeof CLEAR_QUICK_REASONS)[number];

/** The server's limits for the reason of a check (trimmed). */
export const CLEAR_REASON_MIN_LENGTH = 3;
export const CLEAR_REASON_MAX_LENGTH = 500;

export function clearReasonProblem(text: string): 'short' | 'long' | null {
  const length = text.trim().length;
  if (length < CLEAR_REASON_MIN_LENGTH) return 'short';
  return length > CLEAR_REASON_MAX_LENGTH ? 'long' : null;
}

export function clearRequest(reason: string, context: DecisionContext) {
  return {
    state: 'CLEARED' as const,
    reason: reason.trim(),
    runId: context.runId,
    expectedEventId: context.basedOnEventId,
  };
}

/* ---- the decision request ---- */

export type ReviewStatus = 'PENDING' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED';

export type DecisionIntent =
  | { kind: 'approve' }
  | { kind: 'reject'; reason: RejectReason; note: string; suggestRule: boolean }
  | { kind: 'undo'; status: ReviewStatus };

/** The result and the latest event the page showed: a decision holds for these, or the server refuses it (409). */
export interface DecisionContext {
  runId: string | null;
  basedOnEventId: string | null;
}

export interface DecisionRequest {
  status: ReviewStatus;
  reasonCode?: RejectReason;
  notes?: string;
  suggestRule?: { scope: 'SUBCATEGORY' };
  runId: string | null;
  basedOnEventId: string | null;
}

export function decisionRequest(intent: DecisionIntent, context: DecisionContext): DecisionRequest {
  const base = { runId: context.runId, basedOnEventId: context.basedOnEventId };
  if (intent.kind === 'approve') return { status: 'APPROVED', ...base };
  if (intent.kind === 'undo') return { status: intent.status, ...base };
  return {
    status: 'REJECTED',
    reasonCode: intent.reason,
    notes: intent.note.trim(),
    ...(intent.suggestRule ? { suggestRule: { scope: 'SUBCATEGORY' as const } } : {}),
    ...base,
  };
}

/* ---- undo: a compensating decision inside ten seconds, never a deletion ---- */

export const UNDO_SECONDS = 10;

/**
 * What an undo goes back to. A decision on an older result never comes back: the product is simply to review again,
 * as the review screen has always treated it.
 */
export function undoStatus(previous: string | null | undefined): 'PENDING' | 'IN_REVIEW' {
  return previous === 'IN_REVIEW' ? 'IN_REVIEW' : 'PENDING';
}

/** Whole seconds left to undo (10 down to 0); a clock that went backwards never grants more than ten. */
export function undoSecondsLeft(doneAt: number, now: number): number {
  const elapsed = Math.max(0, now - doneAt);
  return Math.min(UNDO_SECONDS, Math.max(0, Math.ceil((UNDO_SECONDS * 1000 - elapsed) / 1000)));
}

/* ---- blockers: shown as text beside Approve, each one a way to the item ---- */

export interface BlockerView {
  /** Stable per blocker (code and target), for keys and test ids. */
  id: string;
  code: string;
  messageKey: string;
  params: Record<string, unknown>;
  target: { kind: 'attribute' | 'images' | 'text'; key: string } | null;
}

export function blockerViews(blockers: readonly Blocker[]): BlockerView[] {
  const seen = new Set<string>();
  const views: BlockerView[] = [];
  for (const blocker of blockers) {
    if (!blocker.code) continue;
    const id = `${blocker.code}:${blocker.target?.kind ?? ''}:${blocker.target?.key ?? ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    views.push({
      id,
      code: blocker.code,
      messageKey: `review:blockers.${blocker.code}`,
      params: blocker.params,
      target: blocker.target,
    });
  }
  return views;
}

export type BlockerTarget = { kind: 'attribute' | 'images' | 'text'; key: string };

/** Where a blocker leads: an attribute row, the Images step, or the text of the product. */
export function blockerJump(blocker: Pick<Blocker, 'target'>): BlockerTarget {
  return blocker.target ?? { kind: 'text', key: '' };
}

export type GateReason = 'loading' | 'permission' | 'blockers' | 'busy';

/** Whether Approve may be pressed and, when not, the one reason to say beside it. */
export function approveGate(state: { blockers: number; canDecide: boolean; busy: boolean; loaded: boolean }): {
  disabled: boolean;
  reason: GateReason | null;
} {
  if (!state.loaded) return { disabled: true, reason: 'loading' };
  if (!state.canDecide) return { disabled: true, reason: 'permission' };
  if (state.blockers > 0) return { disabled: true, reason: 'blockers' };
  if (state.busy) return { disabled: true, reason: 'busy' };
  return { disabled: false, reason: null };
}

/* ---- a refused save ---- */

export type DecisionFailure =
  | { kind: 'conflict'; conflict: ConflictInfo; code: string }
  | { kind: 'blocked'; conflict: ConflictInfo }
  | { kind: 'error'; message: string };

/**
 * A 409 means someone else saved first (the ConflictDialog, the typed text kept) except BLOCKED, which is the
 * server's own blockers answering an approval: those go back beside the button. Everything else is an error line.
 */
export function classifyDecisionFailure(error: unknown): DecisionFailure {
  if (error instanceof ConflictError) {
    if (error.code === 'BLOCKED') return { kind: 'blocked', conflict: error.conflict };
    return { kind: 'conflict', conflict: error.conflict, code: error.code ?? 'REVIEW_STALE' };
  }
  if (error instanceof ApiError) return { kind: 'error', message: error.message };
  return { kind: 'error', message: errorText(error, 'errors:REVIEW_SAVE_FAILED') };
}

/* ---- the review bundle (GET /api/products/:ean/review), read tolerantly ---- */

const text = z.string().nullable().catch(null);

const BlockerSchema = z.object({
  code: z.string().catch(''),
  target: z
    .object({ kind: z.enum(['attribute', 'images', 'text']).catch('text'), key: z.string().catch('') })
    .nullable()
    .catch(null),
  messageCode: text.optional().transform((value) => value ?? null),
  params: z.record(z.string(), z.unknown()).catch({}),
});

const BundleAttributeSchema = z.object({
  code: z.string(),
  name: text,
  value: text,
  aiValue: text,
  confidence: z.number().nullable().catch(null),
  required: z.boolean().catch(false),
  applicable: z.boolean().catch(true),
  criticality: z.enum(['CRITICAL', 'STANDARD', 'EDITORIAL']).catch('STANDARD'),
  checkState: z.enum(['TO_CHECK', 'VERIFIED_BY_RULE', 'ACCEPTED', 'EDITED', 'CLEARED']).catch('TO_CHECK'),
  hasEvidence: z.boolean().catch(false),
  edited: z.boolean().catch(false),
});

const ReviewRowSchema = z
  .object({
    status: z.enum(['PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED']).catch('PENDING'),
    notes: z.string().catch(''),
    updated_by: text,
    updated_at: text,
    run_id: text,
    applies: z.boolean().catch(false),
  })
  .nullable()
  .catch(null);

export const ReviewBundleSchema = z.object({
  ean: z.string(),
  runId: text,
  review: ReviewRowSchema,
  attributes: z
    .array(z.unknown())
    .catch([])
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = BundleAttributeSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    ),
  blockers: z
    .array(z.unknown())
    .catch([])
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = BlockerSchema.safeParse(item);
        return parsed.success && parsed.data.code ? [parsed.data] : [];
      })
    ),
  lastEventId: text,
  currentUser: text,
  publishedRunId: text,
});

export type ReviewBundle = z.infer<typeof ReviewBundleSchema>;
export type BundleAttribute = ReviewBundle['attributes'][number];

export function loadReviewBundle(ean: string): Promise<ReviewBundle> {
  const url = `/api/products/${encodeURIComponent(ean)}/review`;
  return dedupedRead(url, () => api.request(url, ReviewBundleSchema, { fallbackKey: 'errors:REVIEW_LOAD_FAILED' }));
}

/* ---- the calls ---- */

const SavedReviewSchema = z.object({ status: z.string().catch('') }).passthrough();

export function submitDecision(ean: string, request: DecisionRequest) {
  return api.request(`/api/products/${encodeURIComponent(ean)}/review`, SavedReviewSchema, {
    method: 'PUT',
    body: request,
    fallbackKey: 'errors:REVIEW_SAVE_FAILED',
  });
}

export type CheckState = 'ACCEPTED' | 'EDITED' | 'CLEARED';

const SavedCheckSchema = z.object({ eventId: z.string().nullable().catch(null) }).passthrough();

/** Marks the AI value of an attribute checked, or cleared. Resolves with the event it wrote (the next base). */
export async function saveAttributeCheck(
  ean: string,
  code: string,
  state: CheckState,
  context: { runId: string | null; expectedEventId: string | null; reason?: string }
): Promise<string | null> {
  const saved = await api.request(
    `/api/products/${encodeURIComponent(ean)}/attributes/${encodeURIComponent(code)}/check`,
    SavedCheckSchema,
    {
      method: 'PUT',
      body: {
        state,
        runId: context.runId,
        expectedEventId: context.expectedEventId,
        ...(context.reason ? { reason: context.reason.trim() } : {}),
      },
      fallbackKey: 'errors:REVIEW_SAVE_FAILED',
    }
  );
  return saved.eventId;
}

/* ---- what changed since the published version ---- */

const ChangeSchema = z.object({
  attribute: z.string(),
  before: text,
  after: text,
  by: z.string().catch(''),
  at: text,
});

export const PublishedDiffSchema = z.object({
  publishedRunId: text,
  publishedAt: text,
  currentRunId: text,
  runChanged: z.boolean().catch(false),
  changes: z
    .array(z.unknown())
    .catch([])
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = ChangeSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    ),
});

export type PublishedDiff = z.infer<typeof PublishedDiffSchema>;

export function loadPublishedDiff(ean: string, signal?: AbortSignal): Promise<PublishedDiff> {
  return api.request(`/api/products/${encodeURIComponent(ean)}/published-diff`, PublishedDiffSchema, {
    signal,
    fallbackKey: 'errors:REVIEW_LOAD_FAILED',
  });
}
