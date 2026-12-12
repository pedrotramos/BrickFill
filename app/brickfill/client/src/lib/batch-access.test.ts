import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccessRefresher, emitBatchRefusal, onBatchRefusal } from './batch-access';

/** A stand-in for window / document: a bag of listeners that tests can fire. */
function target() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => void listeners.get(type)?.delete(listener),
    fire: (type: string) => listeners.get(type)?.forEach((listener) => listener()),
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

function setup(options: { visible?: boolean; load?: () => Promise<void> } = {}) {
  const win = target();
  const doc = target();
  let visible = options.visible ?? true;
  const load = vi.fn(options.load ?? (() => Promise.resolve()));
  const refresher = createAccessRefresher({ load, isVisible: () => visible, window: win, document: doc });
  return {
    win,
    doc,
    load,
    refresher,
    setVisible: (value: boolean) => {
      visible = value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createAccessRefresher: access is read again, but never in a flood', () => {
  it('reads nothing by itself when it starts (the first read belongs to the screen)', () => {
    const { refresher, load } = setup();
    refresher.start();
    expect(load).not.toHaveBeenCalled();
    refresher.stop();
  });

  it('reads again every 60 seconds while the page is visible, and not while it is hidden', async () => {
    const { refresher, load, setVisible } = setup();
    refresher.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(1);
    setVisible(false);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(load).toHaveBeenCalledTimes(1);
    setVisible(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    refresher.stop();
  });

  it('reads again when the tab becomes visible and when the window regains focus, but not when it turns hidden', async () => {
    const { refresher, load, win, doc, setVisible } = setup({ visible: false });
    refresher.start();
    doc.fire('visibilitychange'); // still hidden: nothing
    expect(load).not.toHaveBeenCalled();
    setVisible(true);
    doc.fire('visibilitychange');
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    win.fire('focus');
    expect(load).toHaveBeenCalledTimes(2);
    refresher.stop();
  });

  it('coalesces a burst (focus and visibility fire together) into one read', async () => {
    const { refresher, load, win, doc } = setup();
    refresher.start();
    doc.fire('visibilitychange');
    win.fire('focus');
    win.fire('focus');
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    win.fire('focus'); // still inside the minimum gap
    expect(load).toHaveBeenCalledTimes(1);
    refresher.stop();
  });

  it('a refusal reads at once, even inside the gap, and a second refusal while one read is running costs one more read at most', async () => {
    let finish: () => void = () => undefined;
    const { refresher, load, win } = setup({
      load: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    refresher.start();
    win.fire('focus');
    expect(load).toHaveBeenCalledTimes(1);
    void refresher.refresh('refused'); // while the first is in flight
    void refresher.refresh('refused');
    void refresher.refresh('refused');
    expect(load).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    refresher.stop();
  });

  it('a failed read neither throws nor stops the next ones', async () => {
    let fail = true;
    const { refresher, load } = setup({ load: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve()) });
    refresher.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    refresher.stop();
  });

  it('stop removes every listener and the timer', async () => {
    const { refresher, load, win, doc } = setup();
    refresher.start();
    expect(win.count('focus')).toBe(1);
    expect(doc.count('visibilitychange')).toBe(1);
    refresher.stop();
    expect(win.count('focus')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(load).not.toHaveBeenCalled();
  });
});

describe('batch refusals', () => {
  it('tell the listeners about a 401 or a 403, and about nothing else', () => {
    const heard: number[] = [];
    const off = onBatchRefusal((status) => heard.push(status));
    emitBatchRefusal(200);
    emitBatchRefusal(404);
    emitBatchRefusal(409);
    emitBatchRefusal(500);
    emitBatchRefusal(401);
    emitBatchRefusal(403);
    off();
    emitBatchRefusal(403);
    expect(heard).toEqual([401, 403]);
  });
});
