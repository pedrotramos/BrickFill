import { describe, expect, it } from 'vitest';
import {
  LOW_CONFIDENCE,
  groupAttributes,
  moveSelection,
  nextToCheck,
  toCheckReasons,
  visibleOrder,
  type ReviewRow,
} from './attribute-groups';

function row(code: string, extra: Partial<ReviewRow> = {}): ReviewRow {
  return {
    code,
    name: code[0]!.toUpperCase() + code.slice(1),
    value: 'x',
    aiValue: 'x',
    confidence: 0.9,
    criticality: 'STANDARD',
    checkState: 'VERIFIED_BY_RULE',
    hasEvidence: true,
    required: false,
    applicable: true,
    edited: false,
    issueCount: 0,
    ...extra,
  };
}

describe('why a value needs a person', () => {
  it('names a missing reference first', () => {
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', hasEvidence: false }))).toEqual(['NO_REFERENCE']);
  });

  it('names low confidence below the threshold and not at it', () => {
    expect(LOW_CONFIDENCE).toBe(0.7);
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', confidence: 0.69 }))).toContain('LOW_CONFIDENCE');
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', confidence: 0.7 }))).not.toContain('LOW_CONFIDENCE');
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', confidence: null }))).not.toContain('LOW_CONFIDENCE');
  });

  it('names failed checks, a required value left empty, and a cleared value', () => {
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', issueCount: 2 }))).toEqual(['CHECK_FAILED']);
    expect(toCheckReasons(row('a', { checkState: 'TO_CHECK', value: null, aiValue: null, required: true }))).toEqual([
      'REQUIRED_EMPTY',
    ]);
    expect(toCheckReasons(row('a', { checkState: 'CLEARED', value: 'x' }))).toEqual(['CLEARED']);
  });

  it('keeps the order: empty, cleared, checks, confidence', () => {
    const reasons = toCheckReasons(
      row('a', {
        checkState: 'CLEARED',
        hasEvidence: false,
        value: null,
        aiValue: null,
        required: true,
        issueCount: 1,
        confidence: 0.2,
      })
    );
    expect(reasons).toEqual(['REQUIRED_EMPTY', 'CLEARED', 'CHECK_FAILED', 'LOW_CONFIDENCE']);
  });

  it('has no reason for a value verified by a rule, accepted or edited', () => {
    expect(toCheckReasons(row('a'))).toEqual([]);
    expect(toCheckReasons(row('a', { checkState: 'ACCEPTED' }))).toEqual([]);
    expect(toCheckReasons(row('a', { checkState: 'EDITED', edited: true }))).toEqual([]);
  });
});

describe('groupAttributes', () => {
  const rows = [
    row('battery', { checkState: 'TO_CHECK', hasEvidence: false }),
    row('weight', { checkState: 'TO_CHECK', value: null, aiValue: null, required: true, criticality: 'CRITICAL' }),
    row('color', { checkState: 'TO_CHECK', confidence: 0.4 }),
    row('model'),
    row('connection'),
    row('warranty', { checkState: 'ACCEPTED' }),
    row('voltage', { checkState: 'EDITED', edited: true }),
    row('cleared', { checkState: 'CLEARED' }),
    row('unused', { applicable: false, value: null, aiValue: null, checkState: 'VERIFIED_BY_RULE' }),
  ];

  it('puts the values that need a person first, critical ones before the rest, server order after that', () => {
    const groups = groupAttributes(rows);
    expect(groups.toCheck.map((item) => item.code)).toEqual(['weight', 'battery', 'color', 'cleared']);
  });

  it('keeps what a person has checked apart from what a rule verified', () => {
    const groups = groupAttributes(rows);
    expect(groups.checked.map((item) => item.code)).toEqual(['warranty', 'voltage']);
    expect(groups.verified.map((item) => item.code)).toEqual(['model', 'connection']);
  });

  it('does not list an empty, not applicable attribute anywhere', () => {
    const groups = groupAttributes(rows);
    const all = [...groups.toCheck, ...groups.checked, ...groups.verified].map((item) => item.code);
    expect(all).not.toContain('unused');
    expect(groups.counts).toEqual({ toCheck: 4, checked: 2, verified: 2 });
  });

  it('treats a required value that is still empty as to check even when a rule passed it', () => {
    const groups = groupAttributes([row('size', { value: null, aiValue: null, required: true })]);
    expect(groups.toCheck.map((item) => item.code)).toEqual(['size']);
  });

  it('is empty for a product with no attributes', () => {
    expect(groupAttributes([]).counts).toEqual({ toCheck: 0, checked: 0, verified: 0 });
  });

  it('filters by name, code and value without accents or case', () => {
    const named = [
      row('battery', { name: 'Autonomia da bateria', checkState: 'TO_CHECK' }),
      row('color', { name: 'Cor', value: 'Preto', checkState: 'TO_CHECK' }),
    ];
    expect(groupAttributes(named, 'AUTONOMIA').toCheck.map((item) => item.code)).toEqual(['battery']);
    expect(groupAttributes(named, 'preto').toCheck.map((item) => item.code)).toEqual(['color']);
    expect(groupAttributes(named, 'nothing').counts.toCheck).toBe(0);
  });
});

describe('walking the values (K next, J previous, A)', () => {
  const groups = groupAttributes([
    row('a', { checkState: 'TO_CHECK', hasEvidence: false }),
    row('b', { checkState: 'TO_CHECK', hasEvidence: false }),
    row('c', { checkState: 'TO_CHECK', hasEvidence: false }),
    row('d'),
    row('e', { checkState: 'ACCEPTED' }),
  ]);

  it('lists only what is on screen: collapsed groups are skipped', () => {
    expect(visibleOrder(groups, { checked: false, verified: false })).toEqual(['a', 'b', 'c']);
    expect(visibleOrder(groups, { checked: true, verified: false })).toEqual(['a', 'b', 'c', 'e']);
    expect(visibleOrder(groups, { checked: true, verified: true })).toEqual(['a', 'b', 'c', 'e', 'd']);
  });

  it('moves one step and stops at the ends', () => {
    const order = ['a', 'b', 'c'];
    expect(moveSelection(order, 'a', 1)).toBe('b');
    expect(moveSelection(order, 'c', 1)).toBe('c');
    expect(moveSelection(order, 'a', -1)).toBe('a');
    expect(moveSelection(order, null, 1)).toBe('a');
    expect(moveSelection(order, null, -1)).toBe('c');
    expect(moveSelection([], 'a', 1)).toBeNull();
    expect(moveSelection(order, 'gone', 1)).toBe('a');
  });

  it('finds the next value still to check after one, wrapping, or null when none is left', () => {
    expect(nextToCheck(groups, 'a')).toBe('b');
    expect(nextToCheck(groups, 'c')).toBe('a');
    expect(nextToCheck(groups, null)).toBe('a');
    const done = groupAttributes([row('a'), row('b', { checkState: 'ACCEPTED' })]);
    expect(nextToCheck(done, 'a')).toBeNull();
  });
});
