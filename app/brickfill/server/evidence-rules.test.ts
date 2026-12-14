import { describe, expect, it } from 'vitest';
import {
  CRITICALITIES,
  type CriticalityRules,
  checkEdit,
  defaultCriticality,
  editorialViolations,
  effectiveCriticality,
  loadCriticalityRules,
} from './evidence-rules';

const RULES: CriticalityRules = {
  critical_roles: ['size', 'model'],
  standard_roles: ['color', 'brand', 'manufacturer', 'supplier', 'taxonomy', 'other'],
  critical_when_unit: true,
};
const EDITORIAL = { maxLength: 40, forbidEmojis: true, forbidLinks: true };
const source = { sourceUrl: 'https://example.com/spec', excerpt: 'Color: black' };

describe('defaultCriticality', () => {
  it('has the three classes of the design', () => {
    expect(CRITICALITIES).toEqual(['CRITICAL', 'STANDARD', 'EDITORIAL']);
  });

  it('makes an attribute with a unit CRITICAL, whatever its role', () => {
    expect(defaultCriticality({ unit: 'cm', role: 'color' }, RULES)).toBe('CRITICAL');
    expect(defaultCriticality({ unit: ' W ', role: null }, RULES)).toBe('CRITICAL');
  });

  it('ignores the unit when the profile says critical_when_unit is false', () => {
    expect(defaultCriticality({ unit: 'cm', role: 'color' }, { ...RULES, critical_when_unit: false })).toBe('STANDARD');
  });

  it('follows the role: size and model are CRITICAL, color and the others STANDARD', () => {
    expect(defaultCriticality({ unit: null, role: 'size' }, RULES)).toBe('CRITICAL');
    expect(defaultCriticality({ unit: '', role: 'model' }, RULES)).toBe('CRITICAL');
    expect(defaultCriticality({ unit: null, role: 'color' }, RULES)).toBe('STANDARD');
    expect(defaultCriticality({ unit: null, role: 'other' }, RULES)).toBe('STANDARD');
  });

  it('is STANDARD, never CRITICAL, when there is no signal at all (columns or values missing)', () => {
    expect(defaultCriticality({}, RULES)).toBe('STANDARD');
    expect(defaultCriticality({ unit: null, role: null }, RULES)).toBe('STANDARD');
    expect(defaultCriticality({ unit: '   ', role: 'unheard-of' }, RULES)).toBe('STANDARD');
  });

  it("never looks at the attribute name: names are the retailer's", () => {
    expect(defaultCriticality({ name: 'Voltage', unit: null, role: null } as never, RULES)).toBe('STANDARD');
  });
});

describe('effectiveCriticality', () => {
  it('uses the override when there is one, the default otherwise', () => {
    expect(effectiveCriticality('STANDARD', 'EDITORIAL')).toBe('EDITORIAL');
    expect(effectiveCriticality('CRITICAL', null)).toBe('CRITICAL');
    expect(effectiveCriticality('CRITICAL', undefined)).toBe('CRITICAL');
  });
});

describe('loadCriticalityRules', () => {
  it('reads the profile block of the exported content manifest', () => {
    const rules = loadCriticalityRules('default');
    expect(rules.critical_when_unit).toBe(true);
    expect(rules.critical_roles).toEqual(expect.arrayContaining(['size', 'model']));
    expect(rules.standard_roles).toContain('color');
  });

  it('falls back to the default profile for a profile the manifest does not know', () => {
    expect(loadCriticalityRules('no-such-profile')).toEqual(loadCriticalityRules('default'));
  });
});

describe('checkEdit: what each class demands of an edit', () => {
  it('CRITICAL needs evidence (a source with an excerpt, or a screenshot), whatever the reason says', () => {
    expect(checkEdit('CRITICAL', { value: '10 cm', reason: 'a long enough reason' }, EDITORIAL)).toEqual({
      code: 'EVIDENCE_MISSING',
    });
    expect(checkEdit('CRITICAL', { value: '10 cm', reason: 'abc', evidence: source }, EDITORIAL)).toBeUndefined();
    expect(
      checkEdit('CRITICAL', { value: '10 cm', reason: 'abc', evidence: { screenshotPath: '/p.png' } }, EDITORIAL)
    ).toBeUndefined();
  });

  it('STANDARD needs a source, or a reason of at least 10 characters', () => {
    expect(checkEdit('STANDARD', { value: 'blue', reason: 'too short' }, EDITORIAL)).toEqual({
      code: 'REASON_OR_SOURCE_REQUIRED',
    });
    expect(checkEdit('STANDARD', { value: 'blue', reason: '          ' }, EDITORIAL)).toEqual({
      code: 'REASON_OR_SOURCE_REQUIRED',
    });
    expect(checkEdit('STANDARD', { value: 'blue', reason: 'ten chars!' }, EDITORIAL)).toBeUndefined();
    expect(checkEdit('STANDARD', { value: 'blue', reason: 'abc', evidence: source }, EDITORIAL)).toBeUndefined();
  });

  it('EDITORIAL needs no evidence but must pass the validators', () => {
    expect(checkEdit('EDITORIAL', { value: 'A clean sentence.', reason: 'abc' }, EDITORIAL)).toBeUndefined();
    expect(checkEdit('EDITORIAL', { value: 'Great deal 🔥', reason: 'abc' }, EDITORIAL)).toEqual({
      code: 'EDITORIAL_RULE_FAILED',
      rules: ['EMOJI'],
    });
  });
});

describe('editorialViolations (the deterministic subset of the quality rules)', () => {
  it('flags a value over the length limit', () => {
    expect(editorialViolations('x'.repeat(41), EDITORIAL)).toEqual(['LENGTH']);
    expect(editorialViolations('x'.repeat(40), EDITORIAL)).toEqual([]);
  });

  it('flags emojis, and only when the profile forbids them', () => {
    expect(editorialViolations('Nice 😀', EDITORIAL)).toEqual(['EMOJI']);
    expect(editorialViolations('Nice 😀', { ...EDITORIAL, forbidEmojis: false })).toEqual([]);
    expect(editorialViolations('Ünïcode and accents — ok', EDITORIAL)).toEqual([]);
  });

  it('flags links (scheme or www), and only when the profile forbids them', () => {
    expect(editorialViolations('see https://example.com', EDITORIAL)).toEqual(['LINK']);
    expect(editorialViolations('see www.example.com', EDITORIAL)).toEqual(['LINK']);
    expect(editorialViolations('see www.example.com', { ...EDITORIAL, forbidLinks: false })).toEqual([]);
  });

  it('lists every rule that fails, once each, in a fixed order', () => {
    expect(editorialViolations(`😀 https://x.io ${'y'.repeat(40)}`, EDITORIAL)).toEqual(['LENGTH', 'EMOJI', 'LINK']);
  });
});
