import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCH_INTERVAL_MS, RECONCILE_INTERVAL_MS, startWorker } from './worker';

/** The timers of the dispatcher (30 s) and the reconciler (60 s). No database: both are stubs. */

describe('startWorker', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const parts = () => {
    const dispatcher = {
      tick: vi.fn(
        async (): Promise<{ started: boolean; reason: string }> => ({ started: false, reason: 'NOTHING_QUEUED' })
      ),
    };
    const reconciler = { reconcile: vi.fn(async () => ({ failedItems: 0, cancelledItems: 0, requests: 0 })) };
    return { dispatcher, reconciler };
  };

  it('ticks the dispatcher every 30 seconds and the reconciler every 60', async () => {
    expect(DISPATCH_INTERVAL_MS).toBe(30_000);
    expect(RECONCILE_INTERVAL_MS).toBe(60_000);
    const { dispatcher, reconciler } = parts();
    const worker = startWorker({ dispatcher, reconciler });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(dispatcher.tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatcher.tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(dispatcher.tick).toHaveBeenCalledTimes(4);
    expect(reconciler.reconcile).toHaveBeenCalledTimes(2);
    worker.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dispatcher.tick).toHaveBeenCalledTimes(4);
  });

  it('a tick that throws never stops the loop, and a slow tick is not started twice', async () => {
    const { dispatcher, reconciler } = parts();
    dispatcher.tick.mockRejectedValueOnce(new Error('db down'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const worker = startWorker({ dispatcher, reconciler });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dispatcher.tick).toHaveBeenCalledTimes(2);
    log.mockRestore();

    let release: () => void = () => undefined;
    dispatcher.tick.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ started: false, reason: 'OFF' })))
    );
    await vi.advanceTimersByTimeAsync(30_000); // starts the slow one
    await vi.advanceTimersByTimeAsync(60_000); // two more intervals while it is still running
    expect(dispatcher.tick).toHaveBeenCalledTimes(3);
    release();
    worker.stop();
  });

  it('does not keep the process alive (unref) and the dispatcher can be left out', () => {
    const { reconciler } = parts();
    const worker = startWorker({ dispatcher: null, reconciler });
    expect(worker.stop).toBeTypeOf('function');
    worker.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
