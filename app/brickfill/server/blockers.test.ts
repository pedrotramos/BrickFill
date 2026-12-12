import { describe, expect, it } from 'vitest';
import { blockersOf, type BlockerFacts } from './blockers';

const facts = (patch: Partial<BlockerFacts> = {}): BlockerFacts => ({
  hasContent: true,
  attributes: [],
  issues: [],
  images: undefined,
  editedBy: [],
  approver: 'rita@x.com',
  policy: { requireSecondPerson: false, requireRightsCleared: false },
  ...patch,
});
const attribute = (patch: Record<string, unknown> = {}) => ({
  code: 'weight',
  value: '1',
  required: false,
  applicable: true,
  criticality: 'STANDARD' as const,
  checkState: 'VERIFIED_BY_RULE' as const,
  hasEvidence: true,
  ...patch,
});

describe('blockersOf (what stops an approval, one pure function over the facts)', () => {
  it('is empty for a product with nothing in the way', () => {
    expect(blockersOf(facts({ attributes: [attribute()] }))).toEqual([]);
  });

  it('NO_CONTENT when the enrichment left nothing to approve', () => {
    expect(blockersOf(facts({ hasContent: false })).map((b) => b.code)).toEqual(['NO_CONTENT']);
  });

  it('ATTRIBUTE_TO_CHECK for a CRITICAL attribute with evidence that nobody checked and no rule verified', () => {
    const [blocker] = blockersOf(
      facts({ attributes: [attribute({ criticality: 'CRITICAL', checkState: 'TO_CHECK' })] })
    );
    expect(blocker).toEqual({
      code: 'ATTRIBUTE_TO_CHECK',
      target: { kind: 'attribute', key: 'weight' },
      messageCode: 'blockers.ATTRIBUTE_TO_CHECK',
      params: { attribute: 'weight' },
    });
  });

  it('treats a CLEARED check of a CRITICAL attribute as unchecked: it still blocks', () => {
    const cleared = attribute({ criticality: 'CRITICAL', checkState: 'CLEARED' });
    expect(blockersOf(facts({ attributes: [cleared] })).map((b) => `${b.code}:${b.target.key}`)).toEqual([
      'ATTRIBUTE_TO_CHECK:weight',
    ]);
  });

  it('does not block a CRITICAL attribute a person accepted or edited, nor a STANDARD one left unchecked', () => {
    const accepted = attribute({ criticality: 'CRITICAL', checkState: 'ACCEPTED' });
    const edited = attribute({ code: 'w2', criticality: 'CRITICAL', checkState: 'EDITED' });
    const standard = attribute({ code: 'w3', criticality: 'STANDARD', checkState: 'TO_CHECK' });
    expect(blockersOf(facts({ attributes: [accepted, edited, standard] }))).toEqual([]);
  });

  it('CRITICAL_WITHOUT_EVIDENCE when a CRITICAL attribute with a value has no evidence at all', () => {
    const blockers = blockersOf(
      facts({ attributes: [attribute({ criticality: 'CRITICAL', hasEvidence: false, checkState: 'TO_CHECK' })] })
    );
    expect(blockers.map((b) => b.code)).toEqual(['CRITICAL_WITHOUT_EVIDENCE']);
    expect(blockers[0]!.target).toEqual({ kind: 'attribute', key: 'weight' });
  });

  it('REQUIRED_MISSING for an applicable required attribute without a value', () => {
    const blockers = blockersOf(facts({ attributes: [attribute({ required: true, value: ' ' })] }));
    expect(blockers.map((b) => b.code)).toEqual(['REQUIRED_MISSING']);
    expect(blockersOf(facts({ attributes: [attribute({ required: true, value: null, applicable: false })] }))).toEqual(
      []
    );
  });

  it('VALIDATION_ERROR for each ERROR issue of the run, not for warnings', () => {
    const blockers = blockersOf(
      facts({
        issues: [
          { code: 'TITLE_TOO_LONG', severity: 'ERROR', field: 'title' },
          { code: 'SHORT_SHORT', severity: 'WARNING', field: 'short_description' },
        ],
      })
    );
    expect(blockers).toEqual([
      {
        code: 'VALIDATION_ERROR',
        target: { kind: 'text', key: 'title' },
        messageCode: 'blockers.VALIDATION_ERROR',
        params: { issue: 'TITLE_TOO_LONG' },
      },
    ]);
  });

  it('image blockers only when the product has an image set; rights only when the policy asks', () => {
    const images = { confirmed: false, processing: true, selected: 1, minimum: 3, rightsCleared: false };
    expect(blockersOf(facts()).map((b) => b.code)).toEqual([]);
    expect(blockersOf(facts({ images })).map((b) => b.code)).toEqual([
      'IMAGES_NOT_CONFIRMED',
      'IMAGE_PROCESSING',
      'IMAGES_BELOW_MINIMUM',
    ]);
    const strict = { requireSecondPerson: false, requireRightsCleared: true };
    expect(blockersOf(facts({ images, policy: strict })).map((b) => b.code)).toContain('RIGHTS_NOT_CLEARED');
  });

  it('SAME_PERSON_EDIT only when the policy asks and the approver wrote an edit of the product', () => {
    const own = facts({ editedBy: ['rita@x.com'] });
    expect(blockersOf(own)).toEqual([]);
    const strict = { requireSecondPerson: true, requireRightsCleared: false };
    expect(blockersOf({ ...own, policy: strict }).map((b) => b.code)).toEqual(['SAME_PERSON_EDIT']);
    expect(blockersOf({ ...own, editedBy: ['bia@x.com'], policy: strict })).toEqual([]);
  });

  it('keeps one blocker per cause, in the order of the design (to check, critical without evidence, required, validation)', () => {
    const blockers = blockersOf(
      facts({
        attributes: [
          attribute({ code: 'b', required: true, value: null }),
          attribute({ code: 'a', criticality: 'CRITICAL', hasEvidence: false, checkState: 'TO_CHECK' }),
        ],
        issues: [{ code: 'X', severity: 'ERROR', field: 'title' }],
      })
    );
    expect(blockers.map((b) => `${b.code}:${b.target.key}`)).toEqual([
      'CRITICAL_WITHOUT_EVIDENCE:a',
      'REQUIRED_MISSING:b',
      'VALIDATION_ERROR:title',
    ]);
  });
});
