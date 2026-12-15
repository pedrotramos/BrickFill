import { z } from 'zod';
import { failureInfo } from './failure-codes';

/*
 * The runs screen's logic (ui-spec 4.8): the four stages a person sees, the products grouped by what went wrong, the
 * receipt, and when to keep reading. The server owns every state and number; nothing here derives one.
 */

const count = z.number().finite();

const CountsSchema = z.object({
  total: count,
  queued: count,
  running: count,
  succeeded: count,
  failed: count,
  cancelled: count,
});

export const RunSchema = z.object({
  id: z.string().min(1),
  source: z.string().catch('USER'),
  requestedBy: z.string().catch(''),
  requestedAt: z.string().nullable().catch(null),
  state: z.string(),
  collectImages: z.boolean().catch(false),
  counts: CountsSchema,
  creditsEstimated: count.catch(0),
  creditsActual: count.nullable().catch(null),
  startedAt: z.string().nullable().catch(null),
  finishedAt: z.string().nullable().catch(null),
});

export const RunItemSchema = z.object({
  ean: z.string(),
  title: z.string().nullable().catch(null),
  stage: z.string().catch('QUEUED'),
  state: z.string(),
  errorCode: z.string().nullable().catch(null),
  creditsEstimated: count.catch(0),
  creditsActual: count.nullable().catch(null),
  durationMs: count.nullable().catch(null),
  jobRunUrl: z.string().nullable().catch(null),
  attempt: count.catch(1),
  cancelRequested: z.boolean().catch(false),
  stalled: z.boolean().catch(false),
});

export const RunListSchema = z.object({ runs: z.array(RunSchema) });
export const RunDetailSchema = RunSchema.extend({ items: z.array(RunItemSchema) });

/** The in-app route of one run (its request id). */
export const runPath = (id: string): string => `/runs/${encodeURIComponent(id)}`;

export type Run = z.infer<typeof RunSchema>;
export type RunItem = z.infer<typeof RunItemSchema>;
export type RunDetail = z.infer<typeof RunDetailSchema>;

/** Finished runs with failures whose products are read for the exception list: the most recent few. */
export const MAX_FAILED_DETAILS = 8;

/**
 * Open runs read again on every poll. Past these, an open run is read until its products are known and then kept, so
 * every card names its products while the polling stays well under the 300 reads a minute (12 polls of 1 + 16).
 */
export const MAX_LIVE_OPEN_DETAILS = 16;

/**
 * The runs whose detail one poll reads, open ones first: every open run (its card names its products and drives the
 * tracker), then the most recent finished runs with failures (the exception list), each once unless it just finished.
 */
export function detailsToRead(list: Run[], cached: ReadonlySet<string>, justDone: ReadonlySet<string>): string[] {
  const open = list.filter(isRunOpen);
  const live = open.filter((run, index) => index < MAX_LIVE_OPEN_DETAILS || !cached.has(run.id));
  const failed = list
    .filter((run) => !isRunOpen(run) && run.counts.failed > 0)
    .slice(0, MAX_FAILED_DETAILS)
    .filter((run) => justDone.has(run.id) || !cached.has(run.id));
  return [...live, ...failed].map((run) => run.id);
}

/** Runs `task` over `items`, at most `size` at a time, so a screen with many runs never bursts the API. */
export async function inBatches<T>(items: T[], size: number, task: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map(task));
  }
}

/** How many product names a run card previews before "+N". */
export const PREVIEW_LIMIT = 3;

/** The first few products of a run by name (GTIN when it has none) and how many are left out. */
export function previewOf(items: RunItem[]): { names: string[]; more: number } {
  const shown = items.slice(0, PREVIEW_LIMIT);
  return { names: shown.map((item) => item.title?.trim() || item.ean), more: items.length - shown.length };
}

/** The four stages of the tracker, in order (research, capture, writing, verification). */
export const STAGE_KEYS = ['SEARCH', 'CAPTURE', 'WRITE', 'VERIFY'] as const;

/** Where a job stage sits in the four; images are scored during verification; DONE is past the last one. */
export function stageIndex(stage: string): number {
  switch (stage) {
    case 'SEARCH':
      return 0;
    case 'CAPTURE':
      return 1;
    case 'WRITE':
      return 2;
    case 'VERIFY':
    case 'IMAGES':
      return 3;
    case 'DONE':
      return 4;
    default:
      return -1;
  }
}

export type StageStatus = 'done' | 'current' | 'upcoming';

export interface Tracker {
  /** The stage of the most advanced product that is running (0..3); null when none is. */
  current: number | null;
  stages: StageStatus[];
  /** Only queued products: nothing has started. */
  waiting: boolean;
  /** Nothing is open any more: the tracker gives way to the receipt. */
  finished: boolean;
  /** Products that are collecting or scoring images right now. */
  imagesActive: number;
}

const isRunning = (item: RunItem) => item.state === 'RUNNING' || item.state === 'CLAIMED';

export function trackerOf(items: RunItem[]): Tracker {
  const running = items.filter(isRunning);
  const queued = items.some((item) => item.state === 'QUEUED');
  if (running.length === 0) {
    const finished = !queued;
    return {
      current: null,
      stages: STAGE_KEYS.map(() => (finished ? 'done' : 'upcoming')),
      waiting: queued,
      finished,
      imagesActive: 0,
    };
  }
  const current = Math.min(3, Math.max(0, ...running.map((item) => stageIndex(item.stage))));
  return {
    current,
    stages: STAGE_KEYS.map((_, index) => (index < current ? 'done' : index === current ? 'current' : 'upcoming')),
    waiting: false,
    finished: false,
    imagesActive: running.filter((item) => item.stage === 'IMAGES').length,
  };
}

export interface ExceptionGroup {
  code: string;
  known: boolean;
  count: number;
  eans: string[];
  items: RunItem[];
  retryable: boolean;
  retryCredits: number | null;
  /** Credits the retry of the whole group spends; null when the registry does not say. */
  creditsTotal: number | null;
  action: string;
}

/** Failed products grouped by failure code, the largest group first (ties keep the order they first appeared). */
export function groupExceptions(items: RunItem[]): ExceptionGroup[] {
  const groups = new Map<string, RunItem[]>();
  for (const item of items) {
    if (item.state !== 'FAILED') continue;
    const code = item.errorCode ?? 'UNKNOWN';
    groups.set(code, [...(groups.get(code) ?? []), item]);
  }
  return [...groups.entries()]
    .map(([code, grouped]): ExceptionGroup => {
      const info = failureInfo(code);
      const retryable = info.retryable;
      return {
        code,
        known: info.known,
        count: grouped.length,
        eans: grouped.map((item) => item.ean),
        items: grouped,
        retryable,
        retryCredits: info.retryCredits,
        creditsTotal: retryable && info.retryCredits !== null ? info.retryCredits * grouped.length : null,
        action: info.action,
      };
    })
    .sort((a, b) => b.count - a.count);
}

export type RunPhase = 'QUEUED' | 'RUNNING' | 'DONE' | 'DONE_WITH_FAILURES' | 'FAILED' | 'CANCELLED';

export function runPhase(run: Run): RunPhase {
  switch (run.state) {
    case 'QUEUED':
      return 'QUEUED';
    case 'RUNNING':
      return 'RUNNING';
    case 'SUCCEEDED':
      return run.counts.failed > 0 ? 'DONE_WITH_FAILURES' : 'DONE';
    case 'CANCELLED':
      return 'CANCELLED';
    default:
      return 'FAILED';
  }
}

export const isRunOpen = (run: Pick<Run, 'state'>) => run.state === 'QUEUED' || run.state === 'RUNNING';

/** Keep reading only while a run is open (Zeigarnik: it ends by itself, and a closed list does not change). */
export const hasOpenRun = (runs: Run[]): boolean => runs.some(isRunOpen);

/** Runs that were open in the previous read and are finished in this one: announced once, then forgotten. */
export function finishedRuns(previous: Run[], next: Run[]): Run[] {
  const was = new Set(previous.filter(isRunOpen).map((run) => run.id));
  return next.filter((run) => was.has(run.id) && !isRunOpen(run));
}

export interface Receipt {
  estimated: number;
  actual: number | null;
  /** Actual minus estimated; negative is cheaper than reserved. */
  delta: number | null;
}

export function receipt(run: Pick<Run, 'creditsEstimated' | 'creditsActual'>): Receipt {
  const actual = run.creditsActual;
  return {
    estimated: run.creditsEstimated,
    actual,
    delta: actual === null ? null : Math.round((actual - run.creditsEstimated) * 100) / 100,
  };
}

const DAY_MS = 24 * 3_600_000;

/** Open runs, the runs of the last 24 hours, and the older ones (behind "Load older"), newest first in each. */
export function splitRuns(runs: Run[], now: Date): { open: Run[]; recent: Run[]; older: Run[] } {
  const stamp = (run: Run) => Date.parse(run.finishedAt ?? run.requestedAt ?? '') || 0;
  const newestFirst = [...runs].sort((a, b) => stamp(b) - stamp(a));
  const cutoff = now.getTime() - DAY_MS;
  return {
    open: newestFirst.filter(isRunOpen),
    recent: newestFirst.filter((run) => !isRunOpen(run) && stamp(run) >= cutoff),
    older: newestFirst.filter((run) => !isRunOpen(run) && stamp(run) < cutoff),
  };
}

/** "3 h 12 min", "14 min", "under 1 min" in the language of the screen; `null` while it is not known. */
export function formatDuration(ms: number | null, language = 'en'): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const totalMinutes = Math.floor(ms / 60_000);
  const unit = (value: number, name: 'hour' | 'minute') =>
    new Intl.NumberFormat(language, { style: 'unit', unit: name, unitDisplay: 'short' }).format(value);
  if (totalMinutes < 1) return `< ${unit(1, 'minute')}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${unit(hours, 'hour')} ${unit(minutes, 'minute')}` : unit(minutes, 'minute');
}

/** How long a run took: start to finish, or start to now while it is open; `null` before it started. */
export function runDurationMs(run: Pick<Run, 'startedAt' | 'finishedAt'>, now: Date): number | null {
  const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
  if (Number.isNaN(start)) return null;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now.getTime();
  return Number.isNaN(end) ? null : Math.max(0, end - start);
}

/**
 * The products to retry across runs, newest run first: a product that failed in an older run and was enriched again
 * since (it appears in a newer run, whatever its outcome) is not listed again.
 */
export function failuresAcrossRuns(details: { id: string; requestedAt: string | null; items: RunItem[] }[]): RunItem[] {
  const newestFirst = [...details].sort(
    (a, b) => (Date.parse(b.requestedAt ?? '') || 0) - (Date.parse(a.requestedAt ?? '') || 0)
  );
  const seen = new Set<string>();
  const failed: RunItem[] = [];
  for (const detail of newestFirst) {
    const here = new Set<string>();
    for (const item of detail.items) {
      if (seen.has(item.ean)) continue;
      here.add(item.ean);
      if (item.state === 'FAILED') failed.push(item);
    }
    for (const ean of here) seen.add(ean);
  }
  return failed;
}
