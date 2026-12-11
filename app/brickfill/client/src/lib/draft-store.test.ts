import { describe, expect, it, vi } from 'vitest';
import { createDraftStore, draftKey } from './draft-store';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, value: string) => void data.set(name, value),
    removeItem: (name: string) => void data.delete(name),
    data,
  };
}

const conflict = {
  by: 'ana@example.com',
  at: '2026-12-11T10:00:00Z',
  changes: [{ field: 'title', label: null, before: 'Old', after: 'Theirs' }],
  latestEventId: 'evt-9',
};

const clock = () => {
  let t = Date.parse('2026-12-11T09:00:00Z');
  return () => new Date((t += 1000));
};

describe('draftKey', () => {
  it('builds one key per screen, object and field', () => {
    expect(draftKey('review', '7891234567895', 'title')).toBe('review:7891234567895:title');
  });

  it('refuses empty parts and separators inside parts', () => {
    expect(() => draftKey('review', '', 'title')).toThrow();
    expect(() => draftKey('review', 'a:b', 'title')).toThrow();
  });
});

describe('draft store', () => {
  it('keeps what was typed with the event it was based on, across a reload', () => {
    const storage = memoryStorage();
    createDraftStore(storage, { now: clock() }).save('review:1:title', 'Mine', 'evt-3');
    const reloaded = createDraftStore(storage).get('review:1:title');
    expect(reloaded).toMatchObject({ value: 'Mine', baseEventId: 'evt-3', conflict: null });
  });

  it('keeps the draft when the save is refused with a conflict (409)', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'Mine', 'evt-3');
    store.markConflict('review:1:title', conflict);
    expect(store.get('review:1:title')).toMatchObject({ value: 'Mine', baseEventId: 'evt-3', conflict });
  });

  it('"keep mine" keeps the text and moves its base to the latest event, so the retry is not stale', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'Mine', 'evt-3');
    store.markConflict('review:1:title', conflict);
    const kept = store.keepMine('review:1:title');
    expect(kept).toMatchObject({ value: 'Mine', baseEventId: 'evt-9', conflict: null });
    expect(store.get('review:1:title')).toMatchObject({ value: 'Mine', baseEventId: 'evt-9', conflict: null });
  });

  it('"take theirs" is the only path that throws the draft away', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'Mine', 'evt-3');
    store.markConflict('review:1:title', conflict);
    store.takeTheirs('review:1:title');
    expect(store.get('review:1:title')).toBeNull();
  });

  it('closing the dialog without choosing keeps the draft and the conflict', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'Mine', 'evt-3');
    store.markConflict('review:1:title', conflict);
    // the dialog's dismiss path does nothing to the store
    expect(store.get('review:1:title')?.conflict).toEqual(conflict);
  });

  it('a new keystroke after a conflict keeps the conflict until it is resolved', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'Mine', 'evt-3');
    store.markConflict('review:1:title', conflict);
    store.save('review:1:title', 'Mine, edited', 'evt-3');
    expect(store.get('review:1:title')).toMatchObject({ value: 'Mine, edited', conflict });
  });

  it('marking a conflict without a draft does nothing', () => {
    const store = createDraftStore(memoryStorage());
    expect(store.markConflict('review:1:title', conflict)).toBeNull();
    expect(store.get('review:1:title')).toBeNull();
  });

  it('is idempotent: resolving twice or discarding a missing draft does not throw', () => {
    const store = createDraftStore(memoryStorage());
    expect(store.keepMine('review:1:none')).toBeNull();
    expect(() => store.takeTheirs('review:1:none')).not.toThrow();
    expect(() => store.discard('review:1:none')).not.toThrow();
  });

  it('lists the drafts of one screen and object', () => {
    const store = createDraftStore(memoryStorage(), { now: clock() });
    store.save('review:1:title', 'a', null);
    store.save('review:1:color', 'b', null);
    store.save('review:2:title', 'c', null);
    expect(
      store
        .list('review:1:')
        .map((draft) => draft.key)
        .sort()
    ).toEqual(['review:1:color', 'review:1:title']);
  });

  it('notifies subscribers on every change and stops after unsubscribe', () => {
    const store = createDraftStore(memoryStorage());
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.save('review:1:title', 'a', null);
    store.discard('review:1:title');
    unsubscribe();
    store.save('review:1:title', 'b', null);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('ignores corrupted or hostile stored entries instead of crashing', () => {
    const storage = memoryStorage({
      'brickfill.draft.review:1:title': '{not json',
      'brickfill.draft.review:1:color': JSON.stringify({ value: 'x', baseEventId: 42, conflict: 'nope' }),
      'brickfill.draft.review:1:size': JSON.stringify(['array']),
    });
    const store = createDraftStore(storage);
    expect(store.get('review:1:title')).toBeNull();
    expect(store.get('review:1:color')).toMatchObject({ value: 'x', baseEventId: null, conflict: null });
    expect(store.get('review:1:size')).toBeNull();
  });

  it('still keeps the draft in memory when storage is full or blocked', () => {
    const blocked = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    const store = createDraftStore(blocked);
    expect(() => store.save('review:1:title', 'Mine', 'evt-3')).not.toThrow();
    expect(store.get('review:1:title')?.value).toBe('Mine');
    expect(createDraftStore(null).save('review:1:title', 'x', null).value).toBe('x');
  });

  it('refuses a draft that cannot be stored as JSON', () => {
    const store = createDraftStore(memoryStorage());
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => store.save('review:1:title', circular, null)).toThrow();
    expect(store.get('review:1:title')).toBeNull();
  });
});
