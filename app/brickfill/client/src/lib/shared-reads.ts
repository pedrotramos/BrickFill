/*
 * One read at a time per address. A screen that asks for the same URL twice at once (a double effect in development, a
 * prefetch and the page that then needs it) gets the same answer from one request. A read can also be kept for a few
 * seconds (a catalog row read to decide where Next goes is reused by the page it opens). Failures are never kept.
 *
 * Callers do not pass an abort signal into `run`: it is shared, so one caller leaving must not cancel it for another.
 * A caller that no longer wants the answer simply ignores it.
 */

interface Kept {
  value: unknown;
  until: number;
}

const inFlight = new Map<string, Promise<unknown>>();
const kept = new Map<string, Kept>();

export interface ReadOptions {
  /** How long a finished read still answers the same key; 0 (default) shares only reads in flight. */
  keepMilliseconds?: number;
  now?: () => number;
}

export function dedupedRead<T>(key: string, run: () => Promise<T>, options: ReadOptions = {}): Promise<T> {
  const now = options.now ?? Date.now;
  const keptAnswer = kept.get(key);
  if (keptAnswer && keptAnswer.until > now()) return Promise.resolve(keptAnswer.value as T);
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const promise: Promise<T> = run()
    .then((value) => {
      if (options.keepMilliseconds) kept.set(key, { value, until: now() + options.keepMilliseconds });
      return value;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
  inFlight.set(key, promise);
  return promise;
}

/** Forgets what was kept (all of it, or one key): after a write, the next read must be a real one. */
export function resetSharedReads(key?: string): void {
  if (key === undefined) {
    kept.clear();
    inFlight.clear();
  } else {
    kept.delete(key);
  }
}
