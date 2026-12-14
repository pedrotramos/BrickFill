import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import {
  addToSet,
  announce,
  coverOf,
  drop,
  insertAt,
  lift,
  liftMove,
  makeCover,
  moveBy,
  moveTo,
  removeFromSet,
  sameOrder,
  setProblem,
  toSetItems,
  cancelLift,
  type Announcement,
} from './image-order';

const say = (announcement: Announcement) => i18n.t(announcement.key, announcement.params);

describe('ordering the selected images', () => {
  it('moveTo puts an image at an index, clamps the index and never loses or duplicates an image', () => {
    expect(moveTo(['a', 'b', 'c', 'd'], 'c', 0)).toEqual(['c', 'a', 'b', 'd']);
    expect(moveTo(['a', 'b', 'c', 'd'], 'a', 99)).toEqual(['b', 'c', 'd', 'a']);
    expect(moveTo(['a', 'b', 'c', 'd'], 'd', -5)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveTo(['a', 'b'], 'zzz', 0)).toEqual(['a', 'b']);
  });

  it('moveBy moves one step and stops at the ends', () => {
    expect(moveBy(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveBy(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    expect(moveBy(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(moveBy(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c']);
  });

  it('does not mutate its input', () => {
    const order = Object.freeze(['a', 'b', 'c']);
    expect(() => moveTo(order, 'c', 0)).not.toThrow();
    expect(() => moveBy(order, 'a', 1)).not.toThrow();
    expect(() => makeCover(order, 'b', 5)).not.toThrow();
    expect(() => addToSet(order, 'd', 5)).not.toThrow();
    expect(() => removeFromSet(order, 'a')).not.toThrow();
  });

  it('insertAt adds a candidate at a position of the order (drop from the candidates shelf), once, within the maximum', () => {
    expect(insertAt(['a', 'b'], 'x', 1, 5)).toEqual(['a', 'x', 'b']);
    expect(insertAt(['a', 'b'], 'x', 99, 5)).toEqual(['a', 'b', 'x']);
    expect(insertAt(['a', 'b'], 'a', 1, 5)).toEqual(['b', 'a']);
    expect(insertAt(['a', 'b'], 'x', 0, 2)).toEqual(['a', 'b']);
  });
});

describe('the cover rule: exactly one cover, always position 1', () => {
  it('the cover is the first image, and nothing when the set is empty', () => {
    expect(coverOf(['a', 'b'])).toBe('a');
    expect(coverOf([])).toBeNull();
  });

  it('makeCover moves a selected image to the front', () => {
    expect(makeCover(['a', 'b', 'c'], 'c', 5)).toEqual(['c', 'a', 'b']);
    expect(coverOf(makeCover(['a', 'b', 'c'], 'c', 5))).toBe('c');
  });

  it('makeCover on a candidate selects it as the cover when there is room, and leaves a full set alone', () => {
    expect(makeCover(['a', 'b'], 'x', 3)).toEqual(['x', 'a', 'b']);
    expect(makeCover(['a', 'b'], 'x', 2)).toEqual(['a', 'b']);
  });

  it('removing the cover promotes the next image, so a cover always exists while anything is selected', () => {
    expect(coverOf(removeFromSet(['a', 'b', 'c'], 'a'))).toBe('b');
    expect(removeFromSet(['a'], 'a')).toEqual([]);
  });

  it('adding appends (never takes the cover) and ignores duplicates and a full set', () => {
    expect(addToSet(['a'], 'b', 3)).toEqual(['a', 'b']);
    expect(addToSet(['a', 'b'], 'a', 3)).toEqual(['a', 'b']);
    expect(addToSet(['a', 'b'], 'c', 2)).toEqual(['a', 'b']);
  });
});

describe('the invariants of a set the server will accept', () => {
  const usable = new Set(['a', 'b', 'c']);

  it('accepts an empty set and a set of usable images within the maximum', () => {
    expect(setProblem([], usable, 5)).toBeNull();
    expect(setProblem(['b', 'a'], usable, 5)).toBeNull();
  });

  it('names the problem: duplicate, unusable, too many', () => {
    expect(setProblem(['a', 'a'], usable, 5)).toBe('DUPLICATE');
    expect(setProblem(['a', 'zzz'], usable, 5)).toBe('NOT_SELECTABLE');
    expect(setProblem(['a', 'b', 'c'], usable, 2)).toBe('TOO_MANY');
  });

  it('builds the request: selected images get positions 1..n, an image that left the set is sent as not selected', () => {
    expect(toSetItems(['b', 'a'], ['a', 'b', 'c'])).toEqual([
      { id: 'b', selected: true, position: 1 },
      { id: 'a', selected: true, position: 2 },
      { id: 'c', selected: false, position: null },
    ]);
    expect(toSetItems([], ['a'])).toEqual([{ id: 'a', selected: false, position: null }]);
  });

  it('only lists the images that are in the order or were selected before', () => {
    expect(toSetItems(['a'], [])).toEqual([{ id: 'a', selected: true, position: 1 }]);
  });

  it('sameOrder compares by id and position', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameOrder(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('lifting an image with the keyboard (Space lifts, arrows move, Space drops, Esc cancels)', () => {
  it('lift remembers where the image was; an image outside the order cannot be lifted', () => {
    expect(lift(['a', 'b', 'c'], 'b')).toEqual({ id: 'b', from: 1, before: ['a', 'b', 'c'] });
    expect(lift(['a', 'b'], 'zzz')).toBeNull();
  });

  it('arrows move the lifted image and the result stays a permutation', () => {
    const held = lift(['a', 'b', 'c', 'd'], 'c')!;
    const left = liftMove(['a', 'b', 'c', 'd'], held, -1);
    expect(left).toEqual(['a', 'c', 'b', 'd']);
    expect(liftMove(left, held, 1)).toEqual(['a', 'b', 'c', 'd']);
    expect([...liftMove(['a', 'b', 'c', 'd'], held, -9)].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drop reports where the image was and where it ended', () => {
    const held = lift(['a', 'b', 'c', 'd'], 'c')!;
    const moved = liftMove(['a', 'b', 'c', 'd'], held, -1);
    expect(drop(moved, held)).toEqual({ order: ['a', 'c', 'b', 'd'], from: 3, to: 2 });
  });

  it('Esc puts everything back as it was when the image was lifted', () => {
    const held = lift(['a', 'b', 'c', 'd'], 'c')!;
    expect(cancelLift(held)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('live-region text (WCAG 2.2 dragging alternative)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('says what moved, from where, to where and out of how many', async () => {
    expect(say(announce({ kind: 'moved', from: 3, to: 2, total: 4 }))).toBe('Image 3 moved to position 2 of 4');
    expect(say(announce({ kind: 'dropped', from: 3, to: 2, total: 4 }))).toBe('Image 3 dropped at position 2 of 4');
  });

  it('tells how to use the lifted state, and what happens on Esc', () => {
    expect(say(announce({ kind: 'lifted', position: 3, total: 4 }))).toMatch(
      /Image 3 lifted.*position 3 of 4.*arrow/is
    );
    expect(say(announce({ kind: 'cancelled', position: 3, total: 4 }))).toMatch(/cancel.*position 3 of 4/i);
  });

  it('says when an image cannot move further, and names the cover', () => {
    expect(say(announce({ kind: 'edge', edge: 'first' }))).toMatch(/already first/i);
    expect(say(announce({ kind: 'edge', edge: 'last' }))).toMatch(/already last/i);
    expect(say(announce({ kind: 'cover', from: 2 }))).toBe('Image 2 is now the cover, position 1');
  });

  it('says when an image joins or leaves the publishing order, and when it is full', () => {
    expect(say(announce({ kind: 'added', position: 4, total: 4 }))).toMatch(/added.*position 4 of 4/i);
    expect(say(announce({ kind: 'removed', total: 2 }))).toMatch(/removed.*2 images? left/i);
    expect(say(announce({ kind: 'full', max: 5 }))).toMatch(/5/);
  });

  it('is written in pt-BR and es too, for every kind', async () => {
    const all: Parameters<typeof announce>[0][] = [
      { kind: 'lifted', position: 1, total: 2 },
      { kind: 'moved', from: 1, to: 2, total: 2 },
      { kind: 'dropped', from: 1, to: 2, total: 2 },
      { kind: 'cancelled', position: 1, total: 2 },
      { kind: 'edge', edge: 'first' },
      { kind: 'edge', edge: 'last' },
      { kind: 'cover', from: 2 },
      { kind: 'added', position: 2, total: 2 },
      { kind: 'removed', total: 1 },
      { kind: 'full', max: 5 },
      { kind: 'rejected', total: 1 },
      { kind: 'restored' },
    ];
    for (const language of ['pt-BR', 'es']) {
      await i18n.changeLanguage(language);
      for (const event of all) {
        const text = say(announce(event));
        expect(text, `${language} ${event.kind}`).not.toMatch(/^images:/);
        expect(text.length).toBeGreaterThan(5);
      }
    }
    await i18n.changeLanguage('en');
  });
});
