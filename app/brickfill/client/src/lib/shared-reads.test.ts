import { describe, expect, it } from 'vitest';
import { dedupedRead, resetSharedReads } from './shared-reads';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
};

describe('dedupedRead', () => {
  it('runs one read for the same key asked twice at once (a double effect, a prefetch and its use)', async () => {
    resetSharedReads();
    const gate = deferred<string>();
    let runs = 0;
    const run = () => ((runs += 1), gate.promise);
    const first = dedupedRead('/api/a', run);
    const second = dedupedRead('/api/a', run);
    gate.resolve('answer');
    expect(await Promise.all([first, second])).toEqual(['answer', 'answer']);
    expect(runs).toBe(1);
  });

  it('reads again once the first one is done, unless a time to keep it was given', async () => {
    resetSharedReads();
    let runs = 0;
    const run = async () => ++runs;
    expect(await dedupedRead('/api/a', run)).toBe(1);
    expect(await dedupedRead('/api/a', run)).toBe(2);
    let now = 1_000;
    expect(await dedupedRead('/api/b', run, { keepMilliseconds: 5_000, now: () => now })).toBe(3);
    now = 4_000;
    expect(await dedupedRead('/api/b', run, { keepMilliseconds: 5_000, now: () => now })).toBe(3);
    now = 6_001;
    expect(await dedupedRead('/api/b', run, { keepMilliseconds: 5_000, now: () => now })).toBe(4);
  });

  it('keeps different keys apart and never keeps a failure', async () => {
    resetSharedReads();
    let runs = 0;
    const failing = async () => {
      runs += 1;
      throw new Error('429');
    };
    await expect(dedupedRead('/api/a', failing, { keepMilliseconds: 5_000 })).rejects.toThrow('429');
    await expect(dedupedRead('/api/a', failing, { keepMilliseconds: 5_000 })).rejects.toThrow('429');
    expect(runs).toBe(2);
    expect(await dedupedRead('/api/x', async () => 'x')).toBe('x');
    expect(await dedupedRead('/api/y', async () => 'y')).toBe('y');
  });

  it('lets a caller drop what was kept (after a write)', async () => {
    resetSharedReads();
    let runs = 0;
    const run = async () => ++runs;
    await dedupedRead('/api/a', run, { keepMilliseconds: 60_000 });
    resetSharedReads('/api/a');
    expect(await dedupedRead('/api/a', run, { keepMilliseconds: 60_000 })).toBe(2);
  });
});
