import { z } from 'zod';

/*
 * Guarded batch approval, the client's half (ui-spec §4.7). Two things live here and nowhere else: what the server
 * says (parsed tolerantly) and the rules the screens obey: the sample-state machine and the lock on the release.
 *
 * The server decides everything that matters (who is eligible, which products are drawn, whether the release is
 * allowed); the page never builds a list of products. The lock below is a belt on top of the server's braces: the page
 * unlocks only when the server and the sample itself both agree, never on one of them alone.
 */

export type Verdict = 'PASS' | 'DEFECT';

const text = z.string().nullable().catch(null);
const count = z.number().catch(0);

export const SampleItemSchema = z.object({
  ean: z.string(),
  title: text,
  subcategoryId: text,
  // a verdict this build does not know is "not judged yet": the person judges again, nothing is assumed
  verdict: z.enum(['PASS', 'DEFECT']).nullable().catch(null),
  defectReason: text,
});
export type SampleItem = z.infer<typeof SampleItemSchema>;

export const BATCH_STATES = ['SAMPLING', 'BLOCKED', 'RELEASED', 'CANCELLED'] as const;
export type BatchState = (typeof BATCH_STATES)[number];

export const LOCK_REASONS = ['SAMPLE_INCOMPLETE', 'DEFECTS_ABOVE_LIMIT', 'SAMPLE_TOO_SMALL', 'CANCELLED'] as const;
export type LockReason = (typeof LOCK_REASONS)[number];

const RuleSchema = z
  .object({
    sampleRate: z.number().catch(0.1),
    sampleMin: z.number().catch(5),
    sampleMax: z.number().catch(25),
    maxDefects: z.number().catch(0),
    maxSize: z.number().catch(200),
  })
  .catch({ sampleRate: 0.1, sampleMin: 5, sampleMax: 25, maxDefects: 0, maxSize: 200 });

export const BatchSchema = z.object({
  id: z.string(),
  state: z.enum(BATCH_STATES),
  categoryId: z.string(),
  /** Products that would be approved: the batch as it stands now. */
  size: count,
  /** Products the sample was drawn with. */
  sampleSize: count,
  ruleVersion: count,
  rule: RuleSchema,
  eligibilityHash: z.string(),
  createdBy: z.string().catch(''),
  createdAt: text,
  sample: z.array(SampleItemSchema).catch([]),
  locked: z.boolean().catch(true),
  lockedReason: z.enum(LOCK_REASONS).nullable().catch(null),
  releasedBy: text,
  releasedAt: text,
});
export type Batch = z.infer<typeof BatchSchema>;

export const NotEligibleSchema = z.object({ reason: z.string(), count });
export type NotEligible = z.infer<typeof NotEligibleSchema>;

export const EligibilitySchema = z.object({
  categoryId: z.string().catch(''),
  /** Products a batch drawn now would hold (at most `maxSize`). */
  eligible: count,
  /** Every eligible product found, even past `maxSize`. */
  eligibleTotal: count,
  scanned: count,
  truncated: z.boolean().catch(false),
  maxSize: z.number().catch(200),
  sampleSize: count,
  eligibilityHash: z.string().catch(''),
  notEligible: z.array(NotEligibleSchema).catch([]),
});
export type Eligibility = z.infer<typeof EligibilitySchema>;

/* ---- the sample-state machine ---- */

export interface SampleProgress {
  total: number;
  reviewed: number;
  defects: number;
  remaining: number;
  maxDefects: number;
  /** 0 to 100, whole numbers. */
  percent: number;
}

/** What the sample holds right now, counted from the products themselves (the page's own count, not a copy). */
export function sampleProgress(sample: readonly SampleItem[], maxDefects: number): SampleProgress {
  const total = sample.length;
  const reviewed = sample.filter((item) => item.verdict !== null).length;
  const defects = sample.filter((item) => item.verdict === 'DEFECT').length;
  return {
    total,
    reviewed,
    defects,
    remaining: total - reviewed,
    maxDefects,
    percent: total === 0 ? 0 : Math.round((reviewed / total) * 100),
  };
}

export type SamplePhase = 'EMPTY' | 'JUDGING' | 'COMPLETE' | 'OVER_LIMIT';

/**
 * EMPTY (nothing drawn), JUDGING (products wait for a verdict), COMPLETE (all judged, defects within the limit) or
 * OVER_LIMIT. Past the limit the batch is blocked at once, not at the end: it cannot become releasable by judging more.
 */
export function samplePhase(progress: SampleProgress): SamplePhase {
  if (progress.defects > progress.maxDefects) return 'OVER_LIMIT';
  if (progress.total === 0) return 'EMPTY';
  return progress.reviewed < progress.total ? 'JUDGING' : 'COMPLETE';
}

export type ReleaseLockReason = LockReason | 'RELEASED';
export interface ReleaseLock {
  locked: boolean;
  reason: ReleaseLockReason | null;
}

/** The progress of a batch, by its own sample and its own limit. */
export const progressOf = (batch: Pick<Batch, 'sample' | 'rule'>) =>
  sampleProgress(batch.sample, batch.rule.maxDefects);

/**
 * The lock on the release. Open only when the batch is live, the whole sample is judged, defects are within the limit
 * and the server does not lock it either. Anything else keeps it shut; a lock without a reason fails closed.
 */
export function releaseLock(batch: Pick<Batch, 'state' | 'sample' | 'rule' | 'locked' | 'lockedReason'>): ReleaseLock {
  if (batch.state === 'RELEASED') return { locked: true, reason: 'RELEASED' };
  if (batch.state === 'CANCELLED' || batch.lockedReason === 'CANCELLED') return { locked: true, reason: 'CANCELLED' };
  const progress = progressOf(batch);
  if (progress.defects > progress.maxDefects) return { locked: true, reason: 'DEFECTS_ABOVE_LIMIT' };
  if (progress.total === 0) return { locked: true, reason: 'SAMPLE_TOO_SMALL' };
  if (progress.reviewed < progress.total) return { locked: true, reason: 'SAMPLE_INCOMPLETE' };
  if (batch.locked) return { locked: true, reason: batch.lockedReason ?? 'SAMPLE_INCOMPLETE' };
  return { locked: false, reason: null };
}

/**
 * The product to judge next: the first without a verdict after the one on screen, wrapping to what was left behind.
 * Never the product on screen itself; null when nothing waits.
 */
export function nextToJudge(sample: readonly SampleItem[], after?: string | null): string | null {
  const start = after ? sample.findIndex((item) => item.ean === after) : -1;
  for (let step = 1; step <= sample.length; step += 1) {
    const candidate = sample[(start + step + sample.length) % sample.length];
    if (candidate && candidate.ean !== after && candidate.verdict === null) return candidate.ean;
  }
  return null;
}

/** The live step of the three (Eligible, Sample, Release); `done` once released. A cancelled batch is back to step 1. */
export function stepOf(batch: Batch | null): 1 | 2 | 3 | 'done' {
  if (!batch || batch.state === 'CANCELLED') return 1;
  if (batch.state === 'RELEASED') return 'done';
  return releaseLock(batch).locked ? 2 : 3;
}

/* ---- who may use it ---- */

export type BatchAvailability = 'loading' | 'failed' | 'allowed' | 'feature-off' | 'no-role';

export type BatchIdentity =
  | { state: 'loading' }
  | { state: 'failed' }
  | {
      state: 'ready';
      roles: readonly string[];
      /** `undefined` when the server did not say: unknown, so closed. */
      capabilities: readonly string[] | undefined;
      /** `setup.batchEnabled` of `/api/me`: the workspace switch, which holds for every role, ADMIN included. */
      batchEnabled: boolean | undefined;
    };

/**
 * Whether the person may use guarded batch approval, failing closed: it opens only for a Reviewer or an Admin who
 * holds `review.batch` while the workspace switch is on. Unknown (loading, a failed or partial answer) is never open;
 * the server refuses the same cases on every route, this only decides what to show.
 */
export function batchAvailability(identity: BatchIdentity): BatchAvailability {
  if (identity.state !== 'ready') return identity.state;
  if (!identity.roles.some((role) => role === 'REVIEWER' || role === 'ADMIN')) return 'no-role';
  if (identity.capabilities === undefined) return 'failed';
  if (identity.batchEnabled !== true) return 'feature-off';
  return identity.capabilities.includes('review.batch') ? 'allowed' : 'no-role';
}

/* ---- what a ?batch= address really is, in the workstation ---- */

export type SampleModeState = 'loading' | 'active' | 'not-found' | 'unavailable' | 'error' | 'closed' | 'not-in-sample';

/**
 * Sample mode is for a product of the sample of an open batch, and nothing else. Every other case says what it is:
 * a batch that does not exist (old, foreign or made up), one the person may not use, a failed read, a batch that is
 * over, or a product that is not part of the sample.
 */
export function sampleModeState(input: {
  status: 'loading' | 'ready' | 'error';
  errorCode: string | null;
  batch: Pick<Batch, 'state' | 'sample'> | null;
  ean: string;
  /**
   * What the person may do now (`batchAvailability`, read again while the page is open). Once the switch is off or the
   * capability is gone, sample mode is over whatever was loaded; while access is allowed, still being read or
   * unreadable, the server alone decides (it refuses every call the same way).
   */
  access?: BatchAvailability;
}): SampleModeState {
  if (input.access === 'feature-off' || input.access === 'no-role') return 'unavailable';
  if (input.status === 'loading') return 'loading';
  if (input.status === 'error' || !input.batch) {
    if (input.errorCode === 'BATCH_NOT_FOUND' || input.errorCode === 'INVALID_BATCH') return 'not-found';
    if (input.errorCode === 'BATCH_DISABLED' || input.errorCode === 'FORBIDDEN') return 'unavailable';
    return 'error';
  }
  if (input.batch.state !== 'SAMPLING' && input.batch.state !== 'BLOCKED') return 'closed';
  return input.batch.sample.some((item) => item.ean === input.ean) ? 'active' : 'not-in-sample';
}

/* ---- why products are not in the batch ---- */

export const KNOWN_REASONS = [
  'NOT_AWAITING_REVIEW',
  'EXCEPTION',
  'VALIDATION_ISSUES',
  'NO_CONTENT',
  'CRITICAL_NOT_VERIFIED',
  'REQUIRED_WITHOUT_EVIDENCE',
  'BLOCKED',
  'IMAGES_NOT_READY',
  'RESULT_CHANGED',
  'CHANGED_SINCE_DRAWN',
] as const;
const known = new Set<string>(KNOWN_REASONS);

export interface ReasonRow {
  reason: string;
  count: number;
  /** False for a reason a newer server sent: the screen then says so in neutral words instead of guessing. */
  known: boolean;
}

/** The reasons that hold products back, the largest first; empty ones are left out. */
export function eligibilityRows(notEligible: readonly NotEligible[]): ReasonRow[] {
  return notEligible
    .filter((row) => row.count > 0)
    .map((row) => ({ reason: row.reason, count: row.count, known: known.has(row.reason) }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        Number(b.known) - Number(a.known) ||
        (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)
    );
}

export interface Dropped {
  ean: string;
  reason: string;
}

/** The products that left the batch before the release, grouped by why, the largest group first. */
export function groupDropped(dropped: readonly Dropped[]): { reason: string; count: number }[] {
  const groups = new Map<string, number>();
  for (const item of dropped) groups.set(item.reason, (groups.get(item.reason) ?? 0) + 1);
  return [...groups]
    .map(([reason, total]) => ({ reason, count: total }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1));
}

/** The id the audit records for a batch: the same text the server writes (`batch:<id>@<version>`). */
export const ruleIdOf = (batch: Pick<Batch, 'id' | 'ruleVersion'>) => `batch:${batch.id}@${batch.ruleVersion}`;

/* ---- links and memory ---- */

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A batch id as the server makes them (lower-case UUID), or null: the URL is untrusted input. */
export function parseBatchId(value: string | null | undefined): string | null {
  return typeof value === 'string' && BATCH_ID.test(value) ? value : null;
}

/** A sample product, opened in the one review workstation in sample mode. */
export const sampleLink = (ean: string, batchId: string) => `/review/${encodeURIComponent(ean)}?batch=${batchId}`;
export const batchLink = (batchId?: string | null) => (batchId ? `/review/batch?batch=${batchId}` : '/review/batch');

export interface BatchStorage {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
}

export const OPEN_BATCH_KEY = 'brickfill.batch.open';

/** The batch the person was judging, so coming back resumes it (Zeigarnik). A blocked storage only costs the resume. */
export function rememberBatch(storage: BatchStorage | null | undefined, id: string): void {
  try {
    storage?.setItem(OPEN_BATCH_KEY, id);
  } catch {
    // nothing to remember with
  }
}

export function recallBatch(storage: BatchStorage | null | undefined): string | null {
  try {
    return parseBatchId(storage?.getItem(OPEN_BATCH_KEY));
  } catch {
    return null;
  }
}

export function forgetBatch(storage: BatchStorage | null | undefined): void {
  try {
    storage?.removeItem(OPEN_BATCH_KEY);
  } catch {
    // nothing to forget with
  }
}

export function browserBatchStorage(): BatchStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}
