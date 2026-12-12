import { describe, expect, it } from 'vitest';
import { createBatchFlag } from './enabled';

/** `batch.enabled` (design 4.8): read from the workspace settings, off unless a person turned it on. */
const dbWith = (overrides: unknown, calls: string[] = []) => ({
  async query(text: string) {
    calls.push(text);
    if (overrides === 'fail') throw new Error('database down');
    return { rows: overrides === undefined ? [] : [{ overrides }] };
  },
});

describe('createBatchFlag', () => {
  it('is off before the first read, when there is no settings row, and when the key is absent', async () => {
    expect(createBatchFlag(dbWith({ batch_enabled: true }), '"app"').enabled()).toBe(false);
    for (const overrides of [undefined, {}, { title_max_length: 90 }]) {
      const flag = createBatchFlag(dbWith(overrides), '"app"');
      expect(await flag.refresh()).toBe(false);
      expect(flag.enabled()).toBe(false);
    }
  });

  it('is on only for the boolean true', async () => {
    for (const [value, expected] of [
      [true, true],
      [false, false],
      ['true', false],
      [1, false],
      [null, false],
    ] as const) {
      const flag = createBatchFlag(dbWith({ batch_enabled: value }), '"app"');
      expect(await flag.refresh(), String(value)).toBe(expected);
      expect(flag.enabled()).toBe(expected);
    }
  });

  it('fails closed: a database error turns it off', async () => {
    let overrides: unknown = { batch_enabled: true };
    const flag = createBatchFlag(
      {
        async query() {
          if (overrides === 'fail') throw new Error('down');
          return { rows: [{ overrides }] };
        },
      },
      '"app"'
    );
    expect(await flag.refresh()).toBe(true);
    overrides = 'fail';
    expect(await flag.refresh()).toBe(false);
    expect(flag.enabled()).toBe(false);
  });

  it('reads the global settings row, and asks again only after its time to live', async () => {
    let now = 1_000;
    const calls: string[] = [];
    const flag = createBatchFlag(dbWith({ batch_enabled: true }, calls), '"app"', { ttlMs: 5_000, now: () => now });
    await flag.refresh();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/"app"\.app_settings/);
    expect(calls[0]).toMatch(/id = 1/);
    await flag.current();
    expect(calls).toHaveLength(1);
    now += 6_000;
    await flag.current();
    expect(calls).toHaveLength(2);
  });
});
