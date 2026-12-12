import { describe, expect, it } from 'vitest';
import {
  REJECT_CODES,
  RIGHTS_STATES,
  VARIANTS,
  compactPositions,
  imageFactsOf,
  mergeSet,
  parseRejection,
  parseRestore,
  parseRightsChange,
  validateSet,
  type EffectiveImage,
} from './model';

const img = (id: string, selected: boolean, position: number | null, extra: Partial<EffectiveImage> = {}) => ({
  id,
  selected,
  position,
  ready: true,
  rejected: false,
  rights: 'NOT_CHECKED' as const,
  ...extra,
});

describe('vocabularies', () => {
  it('are the closed lists of design 4.10', () => {
    expect([...REJECT_CODES]).toEqual([
      'WATERMARK',
      'LOW_RESOLUTION',
      'WRONG_PRODUCT',
      'POOR_BACKGROUND_OR_CROP',
      'DUPLICATE',
      'OTHER',
    ]);
    expect([...RIGHTS_STATES]).toEqual(['NOT_CHECKED', 'CLEARED', 'FLAGGED']);
    expect([...VARIANTS]).toEqual(['thumb', 'preview', 'normalized', 'original']);
  });
});

describe('mergeSet', () => {
  const current = [img('a', true, 1), img('b', true, 2), img('c', false, null)];

  it('applies the listed items and leaves the unlisted images as they are', () => {
    const merged = mergeSet(current, [{ id: 'c', selected: true, position: 3 }]);
    expect(merged).toMatchObject({ ok: true });
    if (merged.ok)
      expect(merged.next.map((i) => [i.id, i.selected, i.position])).toEqual([
        ['a', true, 1],
        ['b', true, 2],
        ['c', true, 3],
      ]);
  });

  it('refuses an id that is not an image of the product (another product, or made up)', () => {
    expect(mergeSet(current, [{ id: 'zzz', selected: true, position: 3 }])).toEqual({
      ok: false,
      problem: 'UNKNOWN_IMAGE',
      id: 'zzz',
    });
  });

  it('refuses the same id twice', () => {
    expect(
      mergeSet(current, [
        { id: 'a', selected: true, position: 1 },
        { id: 'a', selected: false, position: null },
      ])
    ).toEqual({ ok: false, problem: 'DUPLICATE_ID', id: 'a' });
  });
});

describe('validateSet: the cover is position 1, exactly one when anything is selected', () => {
  const rules = { max: 5 };
  it('accepts an empty selection, and a contiguous one that starts at the cover', () => {
    expect(validateSet([img('a', false, null)], rules)).toEqual({ ok: true });
    expect(validateSet([img('a', true, 1), img('b', true, 2), img('c', false, null)], rules)).toEqual({ ok: true });
  });
  it('refuses a selection without a cover', () => {
    expect(validateSet([img('a', true, 2), img('b', true, 3)], rules)).toMatchObject({
      ok: false,
      problem: 'COVER_REQUIRED',
    });
  });
  it('refuses two covers', () => {
    expect(validateSet([img('a', true, 1), img('b', true, 1)], rules)).toMatchObject({
      ok: false,
      problem: 'POSITIONS_NOT_CONTIGUOUS',
    });
  });
  it('refuses gaps, zero, negatives, fractions and a selected image without a position', () => {
    for (const set of [
      [img('a', true, 1), img('b', true, 3)],
      [img('a', true, 0)],
      [img('a', true, -1)],
      [img('a', true, 1.5)],
      [img('a', true, null)],
    ]) {
      expect(validateSet(set, rules), JSON.stringify(set)).toMatchObject({ ok: false });
    }
  });
  it('refuses a position on an image that is not selected', () => {
    expect(validateSet([img('a', true, 1), img('b', false, 2)], rules)).toMatchObject({
      ok: false,
      problem: 'UNSELECTED_HAS_POSITION',
    });
  });
  it('refuses more images than images.max_images', () => {
    const six = Array.from({ length: 6 }, (_, i) => img(`i${i}`, true, i + 1));
    expect(validateSet(six, rules)).toMatchObject({ ok: false, problem: 'TOO_MANY' });
    expect(validateSet(six, { max: 6 })).toEqual({ ok: true });
  });
  it('refuses selecting an image with no rendition, or one that is rejected', () => {
    expect(validateSet([img('a', true, 1, { ready: false })], rules)).toMatchObject({
      ok: false,
      problem: 'NOT_SELECTABLE',
      id: 'a',
    });
    expect(validateSet([img('a', true, 1, { rejected: true })], rules)).toMatchObject({
      ok: false,
      problem: 'NOT_SELECTABLE',
    });
  });
});

describe('compactPositions', () => {
  it('renumbers the selected images 1..n in their order, keeping the cover first', () => {
    const next = compactPositions([img('a', true, 1), img('b', true, 2), img('c', true, 4), img('d', false, null)]);
    expect(next.map((i) => [i.id, i.position])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
      ['d', null],
    ]);
  });
});

describe('reason inputs', () => {
  it('a rejection needs a reason code from the closed list; OTHER needs a note', () => {
    expect(parseRejection({ reasonCode: 'WATERMARK' })).toEqual({ ok: true, reasonCode: 'WATERMARK', note: null });
    expect(parseRejection({ reasonCode: 'OTHER', note: '  no good  ' })).toEqual({
      ok: true,
      reasonCode: 'OTHER',
      note: 'no good',
    });
    for (const bad of [
      {},
      { reasonCode: 'NOPE' },
      { reasonCode: 'OTHER' },
      { reasonCode: 'OTHER', note: '   ' },
      { reasonCode: 7 },
      null,
    ]) {
      expect(parseRejection(bad), JSON.stringify(bad)).toEqual({ ok: false });
    }
  });
  it('a restore needs a reason of 3 to 500 characters', () => {
    expect(parseRestore({ reason: ' good photo ' })).toEqual({ ok: true, reason: 'good photo' });
    for (const bad of [{}, { reason: '' }, { reason: 'ab' }, { reason: 'x'.repeat(501) }, { reason: 3 }, null]) {
      expect(parseRestore(bad), JSON.stringify(bad)).toEqual({ ok: false });
    }
  });
  it('a rights change takes a state from the closed list and an optional short note', () => {
    expect(parseRightsChange({ state: 'FLAGGED', note: 'legal asked' })).toEqual({
      ok: true,
      state: 'FLAGGED',
      note: 'legal asked',
    });
    expect(parseRightsChange({ state: 'CLEARED' })).toEqual({ ok: true, state: 'CLEARED', note: null });
    for (const bad of [{}, { state: 'MAYBE' }, { state: 'CLEARED', note: 'x'.repeat(501) }, null]) {
      expect(parseRightsChange(bad), JSON.stringify(bad)).toEqual({ ok: false });
    }
  });
});

describe('imageFactsOf: what the blockers read', () => {
  const base = { confirmed: true, processing: false, minimum: 1, requireRightsCleared: false };
  it('counts the publishable selection: a FLAGGED image is excluded, always', () => {
    const facts = imageFactsOf({
      ...base,
      images: [img('a', true, 1, { rights: 'FLAGGED' }), img('b', true, 2), img('c', false, null)],
    });
    expect(facts.selected).toBe(1);
  });
  it('does not count a selected image that has no rendition', () => {
    expect(imageFactsOf({ ...base, images: [img('a', true, 1, { ready: false })] }).selected).toBe(0);
  });
  it('rights are cleared when every selected image is CLEARED (only matters when the rule requires it)', () => {
    const cleared = imageFactsOf({
      ...base,
      requireRightsCleared: true,
      images: [img('a', true, 1, { rights: 'CLEARED' }), img('b', true, 2, { rights: 'CLEARED' })],
    });
    expect(cleared.rightsCleared).toBe(true);
    const open = imageFactsOf({
      ...base,
      requireRightsCleared: true,
      images: [img('a', true, 1, { rights: 'CLEARED' }), img('b', true, 2)],
    });
    expect(open.rightsCleared).toBe(false);
    expect(open.requireRightsCleared).toBe(true);
  });
  it('passes the confirmation, the processing flag and the minimum through', () => {
    expect(imageFactsOf({ ...base, confirmed: false, processing: true, minimum: 3, images: [] })).toMatchObject({
      confirmed: false,
      processing: true,
      minimum: 3,
      selected: 0,
    });
  });
});
