import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startGalleryPoll } from './gallery-poll';
import { parseGallery, type Gallery } from './images';

const gallery = (status: 'READY' | 'PROCESSING', processing = status === 'PROCESSING'): Gallery =>
  parseGallery({
    set: { processing, recommendedMax: 5, recommendedMin: 1 },
    images: [
      {
        id: 'a'.repeat(32),
        status,
        normalized: status === 'READY' ? { width: 2000, height: 2000, treatments: [] } : null,
        quality: { verdict: 'GOOD', reasons: [], checks: {} },
      },
    ],
  });

const setup = (
  answers: (() => Promise<Gallery>)[],
  options: { paused?: () => boolean; timeoutMs?: number; maxFailures?: number } = {}
) => {
  const load = vi.fn();
  answers.forEach((answer) => load.mockImplementationOnce(answer));
  const onGallery = vi.fn();
  const onStop = vi.fn();
  const stop = startGalleryPoll({ load, onGallery, onStop, intervalMs: 3000, ...options });
  return { load, onGallery, onStop, stop };
};
const ok = (value: Gallery) => () => Promise.resolve(value);
const tick = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);

describe('asking again while the images job works', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts after one interval, not at once, and asks one request at a time', async () => {
    const { load } = setup([ok(gallery('PROCESSING')), ok(gallery('READY'))]);
    expect(load).not.toHaveBeenCalled();
    await tick(2999);
    expect(load).not.toHaveBeenCalled();
    await tick(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps asking every 3 seconds while the answer is still processing, and hands every answer over', async () => {
    const { load, onGallery, onStop } = setup([
      ok(gallery('PROCESSING')),
      ok(gallery('PROCESSING')),
      ok(gallery('READY')),
    ]);
    await tick();
    await tick();
    expect(load).toHaveBeenCalledTimes(2);
    expect(onGallery).toHaveBeenCalledTimes(2);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('stops by itself when the images are ready, and says so', async () => {
    const { load, onStop } = setup([ok(gallery('PROCESSING')), ok(gallery('READY'))]);
    await tick();
    await tick();
    expect(onStop).toHaveBeenCalledWith('ready');
    await tick(30_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('gives up after repeated failures to read, and says so; one failure is forgiven', async () => {
    const fail = () => Promise.reject(new Error('offline'));
    const { load, onStop } = setup([fail, ok(gallery('PROCESSING')), fail, fail, fail], { maxFailures: 3 });
    await tick();
    await tick();
    expect(onStop).not.toHaveBeenCalled();
    await tick();
    await tick();
    expect(onStop).not.toHaveBeenCalled();
    await tick();
    expect(onStop).toHaveBeenCalledWith('failed');
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('gives up after the time limit, so a stuck job is not asked about forever', async () => {
    const { load, onStop } = setup(
      Array.from({ length: 40 }, () => ok(gallery('PROCESSING'))),
      { timeoutMs: 30_000 }
    );
    await tick(30_000);
    await tick();
    expect(onStop).toHaveBeenCalledWith('timeout');
    const calls = load.mock.calls.length;
    await tick(60_000);
    expect(load).toHaveBeenCalledTimes(calls);
  });

  it('stops when the screen leaves: nothing is asked and nothing is reported afterwards', async () => {
    const { load, onGallery, onStop, stop } = setup([ok(gallery('PROCESSING')), ok(gallery('PROCESSING'))]);
    await tick();
    stop();
    await tick(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    expect(onGallery).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that arrives after the screen left', async () => {
    let release: (value: Gallery) => void = () => undefined;
    const slow = () => new Promise<Gallery>((resolve) => (release = resolve));
    const { onGallery, stop } = setup([slow]);
    await tick();
    stop();
    release(gallery('READY'));
    await tick(1);
    expect(onGallery).not.toHaveBeenCalled();
  });

  it('waits (without asking) while a save is in flight, and carries on after', async () => {
    let busy = true;
    const { load } = setup([ok(gallery('READY'))], { paused: () => busy });
    await tick();
    await tick();
    expect(load).not.toHaveBeenCalled();
    busy = false;
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
