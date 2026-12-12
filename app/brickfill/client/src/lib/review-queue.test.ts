import { describe, expect, it } from 'vitest';
import {
  PREFETCH_DELAY_MILLISECONDS,
  isDecidedState,
  isReviewPending,
  prefetchAllowed,
  resolveNextOpen,
  adjacent,
  chooseQueueSort,
  createQueueContext,
  loadQueueContext,
  markDone,
  markOpen,
  nextTarget,
  parseQueuePage,
  positionOf,
  prefetchTarget,
  progressOf,
  resolveQueueContext,
  saveQueueContext,
  skipProduct,
} from './review-queue';

const items = ['a', 'b', 'c', 'd', 'e'].map((ean) => ({ ean, title: `Title ${ean}` }));
const queue = () => createQueueContext(items, { sort: 'title' });

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
    removeItem: (name: string) => void values.delete(name),
  };
}

describe('position', () => {
  it('counts from 1 over the whole queue', () => {
    expect(positionOf(queue(), 'a')).toEqual({ index: 1, total: 5 });
    expect(positionOf(queue(), 'e')).toEqual({ index: 5, total: 5 });
    expect(positionOf(queue(), 'zzz')).toBeNull();
  });

  it('reports reviewed and remaining for the goal-gradient bar', () => {
    let context = queue();
    expect(progressOf(context, 'a')).toEqual({ index: 1, total: 5, reviewed: 0, remaining: 5 });
    context = markDone(markDone(context, 'a'), 'b');
    expect(progressOf(context, 'c')).toEqual({ index: 3, total: 5, reviewed: 2, remaining: 3 });
  });
});

describe('previous and next product ([ and ])', () => {
  it('has no neighbour past either end (no wrapping on the keys)', () => {
    expect(adjacent(queue(), 'a')).toEqual({ previous: null, next: 'b' });
    expect(adjacent(queue(), 'c')).toEqual({ previous: 'b', next: 'd' });
    expect(adjacent(queue(), 'e')).toEqual({ previous: 'd', next: null });
    expect(adjacent(queue(), 'zzz')).toEqual({ previous: null, next: null });
  });
});

describe('skip', () => {
  it('moves the product to the end without a state change and remembers it', () => {
    const skipped = skipProduct(queue(), 'b');
    expect(skipped.eans).toEqual(['a', 'c', 'd', 'e', 'b']);
    expect(skipped.skipped).toEqual(['b']);
    expect(positionOf(skipped, 'b')).toEqual({ index: 5, total: 5 });
  });

  it('leaves a product already last, an unknown one and a repeat alone', () => {
    expect(skipProduct(queue(), 'e').eans).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(skipProduct(queue(), 'zzz').eans).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(skipProduct(skipProduct(queue(), 'a'), 'a').skipped).toEqual(['a']);
  });
});

describe('what comes after a decision', () => {
  it('is the next product that is not done yet', () => {
    const context = markDone(queue(), 'b');
    expect(nextTarget(context, 'b')).toBe('c');
    expect(nextTarget(markDone(context, 'c'), 'b')).toBe('d');
  });

  it('wraps to the first product still open, and ends with null when none is', () => {
    let context = markDone(queue(), 'e');
    expect(nextTarget(context, 'e')).toBe('a');
    context = ['a', 'b', 'c', 'd'].reduce(markDone, context);
    expect(nextTarget(context, 'e')).toBeNull();
  });

  it('works for a product that is not in the queue', () => {
    expect(nextTarget(queue(), 'zzz')).toBe('a');
  });

  it('an undone decision puts the product back among the open ones', () => {
    const context = markOpen(markDone(queue(), 'b'), 'b');
    expect(context.done).toEqual([]);
    expect(nextTarget(context, 'a')).toBe('b');
    expect(markOpen(queue(), 'b')).toEqual(queue());
  });

  it('marking twice changes nothing', () => {
    expect(markDone(markDone(queue(), 'a'), 'a').done).toEqual(['a']);
  });
});

describe('prefetch', () => {
  it('waits a second on the product before reading the next one', () => {
    expect(PREFETCH_DELAY_MILLISECONDS).toBe(1000);
  });

  it('targets the next open product, none at the end', () => {
    expect(prefetchTarget(queue(), 'a')).toBe('b');
    expect(prefetchTarget(markDone(queue(), 'b'), 'a')).toBe('c');
    expect(prefetchTarget(queue(), 'e')).toBeNull();
    expect(prefetchTarget(queue(), 'zzz')).toBeNull();
  });
});

describe('keeping the queue across a reload', () => {
  it('saves and loads the same queue', () => {
    const storage = fakeStorage();
    const context = markDone(skipProduct(queue(), 'a'), 'b');
    saveQueueContext(storage, context);
    expect(loadQueueContext(storage)).toEqual(context);
  });

  it('ignores damaged, foreign or empty storage', () => {
    expect(loadQueueContext(null)).toBeNull();
    expect(loadQueueContext(fakeStorage())).toBeNull();
    const damaged = fakeStorage();
    saveQueueContext(damaged, queue());
    const key = [...damaged.values.keys()][0]!;
    damaged.values.set(key, '{not json');
    expect(loadQueueContext(damaged)).toBeNull();
    damaged.values.set(key, JSON.stringify({ eans: 'nope' }));
    expect(loadQueueContext(damaged)).toBeNull();
    damaged.values.set(key, JSON.stringify({ eans: ['a', 7, null], titles: {}, sort: 'title' }));
    expect(loadQueueContext(damaged)?.eans).toEqual(['a']);
  });

  it('survives blocked storage', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => saveQueueContext(blocked, queue())).not.toThrow();
    expect(loadQueueContext(blocked)).toBeNull();
  });

  it('only resumes a queue that contains the product', () => {
    expect(resolveQueueContext(queue(), 'c')).not.toBeNull();
    expect(resolveQueueContext(queue(), 'zzz')).toBeNull();
    expect(resolveQueueContext(null, 'c')).toBeNull();
  });
});

describe('createQueueContext', () => {
  it('drops duplicates and rows without a GTIN, keeping the first title', () => {
    const context = createQueueContext(
      [
        { ean: 'a', title: 'First' },
        { ean: 'a', title: 'Again' },
        { ean: '', title: 'No GTIN' },
        { ean: 'b', title: '' },
      ],
      { sort: 'impact' }
    );
    expect(context.eans).toEqual(['a', 'b']);
    expect(context.titles).toEqual({ a: 'First' });
    expect(context.sort).toBe('impact');
  });
});

describe('the catalog page the queue is built from', () => {
  it('reads products, the cursor and the total, ignoring unknown fields', () => {
    const page = parseQueuePage({
      rows: [
        { ean: '7890000000001', title: 'Headphones', workflow: { state: 'AWAITING_REVIEW' }, future: true },
        { ean: '7890000000002', title: 'Phone', workflow: { state: 'REOPENED' } },
        { title: 'No GTIN' },
        'junk',
      ],
      nextCursor: 'abc',
      total: 48,
      signals: { available: true },
    });
    expect(page.items.map((item) => item.ean)).toEqual(['7890000000001', '7890000000002']);
    expect(page.items[1]).toMatchObject({ title: 'Phone', state: 'REOPENED' });
    expect(page.nextCursor).toBe('abc');
    expect(page.total).toBe(48);
    expect(page.signals).toBe(true);
  });

  it('reads an empty or malformed answer as an empty page', () => {
    expect(parseQueuePage(null)).toEqual({ items: [], nextCursor: null, total: 0, signals: false });
    expect(parseQueuePage({ rows: 'x', total: 'many' }).items).toEqual([]);
  });

  it('sorts by impact only when signals exist', () => {
    expect(chooseQueueSort(true)).toBe('impact');
    expect(chooseQueueSort(false)).toBe('title');
    expect(chooseQueueSort(undefined)).toBe('title');
  });
});

describe('states that still need a person', () => {
  it('reads the three review states as pending and the rest as decided or not started', () => {
    for (const state of ['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']) expect(isReviewPending(state)).toBe(true);
    for (const state of ['APPROVED', 'PUBLISHED', 'REJECTED']) expect(isDecidedState(state)).toBe(true);
    expect(isDecidedState('IN_REVIEW')).toBe(false);
    expect(isReviewPending('NOT_ENRICHED')).toBe(false);
    expect(isDecidedState('NOT_ENRICHED')).toBe(false);
    expect(isDecidedState(undefined)).toBe(false);
    expect(isReviewPending('SOMETHING_NEW')).toBe(false);
  });
});

describe('Next skips what someone else already decided', () => {
  const states = (decided: string[]) => async (ean: string) => (decided.includes(ean) ? 'APPROVED' : 'AWAITING_REVIEW');

  it('goes to the next product when it is still pending, with nothing skipped', async () => {
    expect(await resolveNextOpen(queue(), 'a', states([]))).toEqual({ target: 'b', skipped: [] });
  });

  it('passes over decided products, and says which, so the queue can mark them done', async () => {
    expect(await resolveNextOpen(queue(), 'a', states(['b', 'c']))).toEqual({ target: 'd', skipped: ['b', 'c'] });
  });

  it('wraps to the top like Next after a decision, and ends with null when nothing is left', async () => {
    expect(await resolveNextOpen(queue(), 'e', states(['a']))).toEqual({ target: 'b', skipped: ['a'] });
    expect(await resolveNextOpen(queue(), 'a', states(['b', 'c', 'd', 'e']))).toEqual({
      target: null,
      skipped: ['b', 'c', 'd', 'e'],
    });
  });

  it('does not check products the person already decided in this session', async () => {
    const asked: string[] = [];
    const loader = async (ean: string) => (asked.push(ean), 'AWAITING_REVIEW');
    await resolveNextOpen(markDone(queue(), 'b'), 'a', loader);
    expect(asked).toEqual(['c']);
  });

  it('opens a product whose state cannot be read instead of blocking the walk', async () => {
    const failing = async (ean: string) => {
      if (ean === 'b') throw new Error('offline');
      return 'AWAITING_REVIEW';
    };
    expect(await resolveNextOpen(queue(), 'a', failing)).toEqual({ target: 'b', skipped: [] });
  });

  it('stops asking after a few products and offers the next one unchecked', async () => {
    const many = createQueueContext(
      Array.from({ length: 12 }, (_, index) => ({ ean: `p${index}`, title: '' })),
      { sort: 'title' }
    );
    const asked: string[] = [];
    const loader = async (ean: string) => (asked.push(ean), 'APPROVED');
    const result = await resolveNextOpen(many, 'p0', loader);
    expect(asked).toHaveLength(5);
    expect(result.target).toBe('p6');
    expect(result.skipped).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
  });
});

describe('when the next product is read ahead', () => {
  it('reads ahead by default, and not on a touch screen or while the server is limiting reads', () => {
    expect(prefetchAllowed({ coarsePointer: false, limitedUntil: 0, now: 1_000 })).toBe(true);
    expect(prefetchAllowed({ coarsePointer: true, limitedUntil: 0, now: 1_000 })).toBe(false);
    expect(prefetchAllowed({ coarsePointer: false, limitedUntil: 5_000, now: 1_000 })).toBe(false);
    expect(prefetchAllowed({ coarsePointer: false, limitedUntil: 5_000, now: 5_000 })).toBe(true);
  });
});
