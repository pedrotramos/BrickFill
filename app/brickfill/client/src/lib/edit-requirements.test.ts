import { describe, expect, it } from 'vitest';
import {
  classifyCriticality,
  editRequirement,
  emptyDraft,
  normalizeNumeric,
  pickImageFile,
  type ManualEvidenceDraft,
} from './manual-evidence';

const png = new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });
const gif = new File([new Uint8Array([1])], 'a.gif', { type: 'image/gif' });
const withShot: ManualEvidenceDraft = { ...emptyDraft, file: png };
const withSource: ManualEvidenceDraft = { ...emptyDraft, sourceUrl: 'https://maker.example/p', excerpt: '5 V' };

describe('classifyCriticality', () => {
  it('uses only the criticality the host supplies', () => {
    expect(classifyCriticality({ criticality: 'CRITICAL' })).toBe('CRITICAL');
    expect(classifyCriticality({ criticality: 'EDITORIAL' })).toBe('EDITORIAL');
  });
  it('is unknown (null) without one, never guessed from the code', () => {
    for (const code of ['gtin', 'voltage', 'title', 'color']) {
      expect(classifyCriticality({ code } as never)).toBeNull();
    }
    expect(classifyCriticality({ criticality: null })).toBeNull();
    expect(classifyCriticality({ criticality: 'BOGUS' as never })).toBeNull();
  });
});

describe('editRequirement: unknown criticality keeps the server rule (evidence required)', () => {
  it('cannot save without evidence, even with a justification', () => {
    const result = editRequirement({
      criticality: null,
      value: 'Red',
      reason: 'label',
      draft: emptyDraft,
      justification: 'seen on the box, long enough',
    });
    expect(result).toMatchObject({
      canSave: false,
      missing: ['source'],
      labelKey: 'attributes:evidencePanel.save.addSource',
    });
  });
  it('ignores the capabilities when the class is unknown', () => {
    const result = editRequirement({
      criticality: null,
      value: 'Red',
      reason: 'label',
      draft: emptyDraft,
      justification: 'seen on the box, long enough',
      justificationOnly: true,
      editorialWithoutEvidence: true,
    });
    expect(result.canSave).toBe(false);
  });
  it('saves with evidence', () => {
    expect(editRequirement({ criticality: null, value: 'Red', reason: 'label', draft: withSource }).canSave).toBe(true);
  });
});

describe('editRequirement: critical requires evidence', () => {
  const base = { criticality: 'CRITICAL' as const, value: '5 V', reason: 'checked the label' };
  it('cannot save with a justification alone', () => {
    const result = editRequirement({ ...base, draft: emptyDraft, justification: 'trust me, it is 5 volts' });
    expect(result.canSave).toBe(false);
    expect(result.missing).toEqual(['source']);
    expect(result.labelKey).toBe('attributes:evidencePanel.save.addSource');
  });
  it('saves with a screenshot or a source and excerpt', () => {
    expect(editRequirement({ ...base, draft: withShot }).canSave).toBe(true);
    expect(editRequirement({ ...base, draft: withSource }).canSave).toBe(true);
  });
  it('says the evidence is wrong, not absent, when it was started but is invalid', () => {
    const result = editRequirement({ ...base, draft: { ...emptyDraft, sourceUrl: 'http://insecure.example' } });
    expect(result.canSave).toBe(false);
    expect(result.labelKey).toBe('attributes:evidencePanel.save.fixEvidence');
  });
});

describe('editRequirement: the button states what is missing', () => {
  it('asks for the value first, then the source, then the reason', () => {
    const none = editRequirement({ criticality: 'CRITICAL', value: ' ', reason: '', draft: emptyDraft });
    expect(none.missing).toEqual(['value', 'source', 'reason']);
    expect(none.labelKey).toBe('attributes:evidencePanel.save.addValue');
    const noSource = editRequirement({ criticality: 'CRITICAL', value: '1', reason: '', draft: emptyDraft });
    expect(noSource.labelKey).toBe('attributes:evidencePanel.save.addSource');
    const noReason = editRequirement({ criticality: 'CRITICAL', value: '1', reason: 'ab', draft: withShot });
    expect(noReason.missing).toEqual(['reason']);
    expect(noReason.labelKey).toBe('attributes:evidencePanel.save.addReason');
  });
  it('reads "Save" when nothing is missing', () => {
    const ready = editRequirement({ criticality: 'CRITICAL', value: '1', reason: 'abc', draft: withShot });
    expect(ready).toMatchObject({ canSave: true, missing: [], labelKey: 'attributes:evidencePanel.save.ready' });
  });
});

describe('editRequirement: standard needs a source or a justification', () => {
  const base = { criticality: 'STANDARD' as const, value: 'Red', reason: 'label says red' };
  it('accepts a one-line justification when the deployment allows it', () => {
    const result = editRequirement({
      ...base,
      draft: emptyDraft,
      justification: 'seen on the box',
      justificationOnly: true,
    });
    expect(result.canSave).toBe(true);
  });
  it('asks for source or justification when neither is given', () => {
    const result = editRequirement({ ...base, draft: emptyDraft, justificationOnly: true });
    expect(result.canSave).toBe(false);
    expect(result.labelKey).toBe('attributes:evidencePanel.save.addSourceOrJustification');
  });
  it('keeps the server rule (a source) while justification-only saves are not accepted there', () => {
    const result = editRequirement({ ...base, draft: emptyDraft, justification: 'seen on the box' });
    expect(result.canSave).toBe(false);
    expect(result.labelKey).toBe('attributes:evidencePanel.save.addSource');
    expect(editRequirement({ ...base, draft: withSource }).canSave).toBe(true);
  });
});

describe('editRequirement: editorial', () => {
  it('requires evidence by default, because the override endpoint does, and names it on the button', () => {
    const result = editRequirement({
      criticality: 'EDITORIAL',
      value: 'A fine title',
      reason: 'tone',
      draft: emptyDraft,
    });
    expect(result).toMatchObject({
      canSave: false,
      missing: ['source'],
      labelKey: 'attributes:evidencePanel.save.addSource',
    });
  });
  it('saves without evidence only when the host says the server accepts it', () => {
    const result = editRequirement({
      criticality: 'EDITORIAL',
      value: 'A fine title',
      reason: 'tone',
      draft: emptyDraft,
      editorialWithoutEvidence: true,
    });
    expect(result).toMatchObject({ canSave: true, missing: [] });
  });
  it('still needs a value and a reason', () => {
    const result = editRequirement({
      criticality: 'EDITORIAL',
      value: '',
      reason: '',
      draft: emptyDraft,
      editorialWithoutEvidence: true,
    });
    expect(result.missing).toEqual(['value', 'reason']);
  });
});

describe('pickImageFile (paste, drop and choose share it)', () => {
  it('returns the first accepted image', () => {
    expect(pickImageFile([gif, png])).toBe(png);
  });
  it('is null for no files, empty lists and non-images (never throws)', () => {
    expect(pickImageFile(null)).toBeNull();
    expect(pickImageFile(undefined)).toBeNull();
    expect(pickImageFile([])).toBeNull();
    expect(pickImageFile([gif])).toBeNull();
  });
});

describe('normalizeNumeric (Postel: accept 1,5 and 1.5)', () => {
  it('turns a decimal comma into a point', () => {
    expect(normalizeNumeric('1,5')).toBe('1.5');
    expect(normalizeNumeric(' 1.5 ')).toBe('1.5');
  });
  it('reads thousands separators by the last separator', () => {
    expect(normalizeNumeric('1.234,5')).toBe('1234.5');
    expect(normalizeNumeric('1,234.5')).toBe('1234.5');
  });
  it('leaves text and unit values alone', () => {
    expect(normalizeNumeric('5 V')).toBe('5 V');
    expect(normalizeNumeric('Red')).toBe('Red');
    expect(normalizeNumeric('')).toBe('');
  });
});
