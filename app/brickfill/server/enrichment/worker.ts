/** How often the dispatcher looks for queued work, and the reconciler for runs that ended badly (design 4.5). */
export const DISPATCH_INTERVAL_MS = 30_000;
export const RECONCILE_INTERVAL_MS = 60_000;

export interface Worker {
  stop(): void;
}

interface Loop {
  intervalMs: number;
  name: string;
  step: () => Promise<unknown>;
}

/**
 * Runs the two loops on timers. A step that throws is logged and the loop goes on; a step that is still running when
 * its next turn comes is not started again. The timers do not keep the process alive.
 */
export function startWorker(parts: {
  dispatcher: { tick(): Promise<unknown> } | null;
  reconciler: { reconcile(): Promise<unknown> } | null;
  dispatchMs?: number;
  reconcileMs?: number;
}): Worker {
  const loops: Loop[] = [];
  if (parts.dispatcher) {
    const { dispatcher } = parts;
    loops.push({
      name: 'dispatcher',
      intervalMs: parts.dispatchMs ?? DISPATCH_INTERVAL_MS,
      step: () => dispatcher.tick(),
    });
  }
  if (parts.reconciler) {
    const { reconciler } = parts;
    loops.push({
      name: 'reconciler',
      intervalMs: parts.reconcileMs ?? RECONCILE_INTERVAL_MS,
      step: () => reconciler.reconcile(),
    });
  }
  const timers = loops.map((loop) => {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      loop
        .step()
        .catch((error: unknown) => console.error(`[enrichment] ${loop.name} failed`, (error as Error).message))
        .finally(() => {
          running = false;
        });
    }, loop.intervalMs);
    timer.unref?.();
    return timer;
  });
  return {
    stop() {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
