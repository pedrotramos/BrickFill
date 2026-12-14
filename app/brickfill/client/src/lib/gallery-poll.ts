import { galleryStatus, type Gallery } from './images';

export type PollStop = 'ready' | 'failed' | 'timeout';

export interface PollOptions {
  load: () => Promise<Gallery>;
  /** Every answer, in order, while the poll is alive. */
  onGallery: (gallery: Gallery) => void;
  /** The poll ended by itself (the images are ready, reads keep failing, or it took too long). Not called by `stop`. */
  onStop: (reason: PollStop) => void;
  /** True while something else is writing (a save): the poll waits instead of reading half-way. */
  paused?: () => boolean;
  intervalMs?: number;
  /** A stuck job is not asked about forever. */
  timeoutMs?: number;
  /** Failed reads in a row before giving up; one that succeeds forgives the earlier ones. */
  maxFailures?: number;
}

export const POLL_INTERVAL_MS = 3000;
export const POLL_TIMEOUT_MS = 5 * 60_000;

/**
 * Asks for the gallery again while the images job scores and normalizes, one request at a time, and stops as soon as
 * nothing is processing. Returns the function that ends it when the screen goes away: after that nothing is read and
 * nothing is reported, even by a request that was already on its way.
 */
export function startGalleryPoll(options: PollOptions): () => void {
  const {
    load,
    onGallery,
    onStop,
    paused,
    intervalMs = POLL_INTERVAL_MS,
    timeoutMs = POLL_TIMEOUT_MS,
    maxFailures = 3,
  } = options;
  const startedAt = Date.now();
  let alive = true;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (reason: PollStop) => {
    if (!alive) return;
    alive = false;
    clearTimeout(timer);
    onStop(reason);
  };
  const tick = async () => {
    if (!alive) return;
    if (Date.now() - startedAt >= timeoutMs) return finish('timeout');
    if (!paused?.()) {
      try {
        const next = await load();
        if (!alive) return;
        failures = 0;
        onGallery(next);
        if (galleryStatus(next) !== 'processing') return finish('ready');
      } catch {
        if (!alive) return;
        failures += 1;
        if (failures >= maxFailures) return finish('failed');
      }
    }
    if (alive) timer = setTimeout(() => void tick(), intervalMs);
  };
  timer = setTimeout(() => void tick(), intervalMs);
  return () => {
    alive = false;
    clearTimeout(timer);
  };
}
