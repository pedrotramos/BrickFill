/*
 * Keeping the answer to "may this person use guarded batch approval" true on a page that stays open. The workspace
 * switch (and a person's role) can change under an open tab, in both directions, so access is read again: when the tab
 * becomes visible, when the window regains focus, on a slow interval while the page is visible, and at once when a batch
 * call is refused (401 or 403). The reads are bounded: a burst counts once, nothing runs while the tab is hidden.
 */

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export type RefreshReason = 'focus' | 'visible' | 'interval' | 'refused';

export interface AccessRefresher {
  /** Starts listening and the interval. The first read belongs to the screen, not to this. */
  start(): void;
  stop(): void;
  refresh(reason: RefreshReason): Promise<void>;
}

export const ACCESS_INTERVAL_MS = 60_000;
/** Reads closer than this to the last one are one burst (focus and visibility fire together). A refusal ignores it. */
export const ACCESS_MIN_GAP_MS = 2_000;

export function createAccessRefresher(options: {
  /** Reads `/api/me` and applies it. A failure is the caller's to handle; here it only ends that read. */
  load: () => Promise<void>;
  isVisible: () => boolean;
  window: EventTargetLike;
  document: EventTargetLike;
  intervalMs?: number;
  minGapMs?: number;
  now?: () => number;
}): AccessRefresher {
  const intervalMs = options.intervalMs ?? ACCESS_INTERVAL_MS;
  const minGapMs = options.minGapMs ?? ACCESS_MIN_GAP_MS;
  const now = options.now ?? Date.now;
  let inFlight: Promise<void> | null = null;
  let again = false;
  let lastEnd = -Infinity;
  let timer: ReturnType<typeof setInterval> | undefined;

  const refresh = (reason: RefreshReason): Promise<void> => {
    const forced = reason === 'refused';
    if (inFlight) {
      // a refusal that arrives while a read runs may be newer than what that read saw: one more read after it, no more
      if (forced) again = true;
      return inFlight;
    }
    if (!forced && now() - lastEnd < minGapMs) return Promise.resolve();
    inFlight = options
      .load()
      .catch(() => undefined)
      .finally(() => {
        lastEnd = now();
        inFlight = null;
        if (again) {
          again = false;
          void refresh('refused');
        }
      });
    return inFlight;
  };

  const onFocus = () => void refresh('focus');
  const onVisibility = () => {
    if (options.isVisible()) void refresh('visible');
  };

  return {
    start() {
      options.window.addEventListener('focus', onFocus);
      options.document.addEventListener('visibilitychange', onVisibility);
      timer = setInterval(() => {
        if (options.isVisible()) void refresh('interval');
      }, intervalMs);
    },
    stop() {
      options.window.removeEventListener('focus', onFocus);
      options.document.removeEventListener('visibilitychange', onVisibility);
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    refresh,
  };
}

/* ---- refusals: any batch call answered 401 or 403 says the access may have changed ---- */

const listeners = new Set<(status: number) => void>();

export function onBatchRefusal(listener: (status: number) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Called by the batch calls with every response status; only 401 and 403 are heard. */
export function emitBatchRefusal(status: number): void {
  if (status !== 401 && status !== 403) return;
  for (const listener of [...listeners]) listener(status);
}
