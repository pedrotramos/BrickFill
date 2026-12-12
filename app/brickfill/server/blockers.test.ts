import { describe, expect, it } from 'vitest';
import {
  blockersOf,
  computeBlockers,
  readBlockerPolicy,
  registerImageFactsProvider,
  type BlockerFacts,
  type ImageFacts,
} from './blockers';

const facts = (patch: Partial<BlockerFacts> = {}): BlockerFacts => ({
  hasContent: true,
  attributes: [],
  issues: [],
  images: undefined,
  editedBy: [],
  approver: 'rita@x.com',
  policy: { requireSecondPerson: false },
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

  it("image blockers only when the product has an image set; rights only when the set's rules ask", () => {
    const images: ImageFacts = {
      confirmed: false,
      processing: true,
      selected: 1,
      minimum: 3,
      rightsCleared: false,
      requireRightsCleared: false,
    };
    expect(blockersOf(facts()).map((b) => b.code)).toEqual([]);
    expect(blockersOf(facts({ images })).map((b) => b.code)).toEqual([
      'IMAGES_NOT_CONFIRMED',
      'IMAGE_PROCESSING',
      'IMAGES_BELOW_MINIMUM',
    ]);
    const strict = { ...images, requireRightsCleared: true };
    expect(blockersOf(facts({ images: strict })).map((b) => b.code)).toContain('RIGHTS_NOT_CLEARED');
    expect(blockersOf(facts({ images: { ...strict, rightsCleared: true } })).map((b) => b.code)).not.toContain(
      'RIGHTS_NOT_CLEARED'
    );
  });

  it('the policy of a deployment no longer carries the rights flag: the images.* rules own it', () => {
    expect(readBlockerPolicy({ IMAGES_REQUIRE_RIGHTS_CLEARED: 'true' } as never)).toEqual({
      requireSecondPerson: false,
    });
    expect(readBlockerPolicy({ APPROVAL_REQUIRE_SECOND_PERSON: 'true' } as never)).toEqual({
      requireSecondPerson: true,
    });
  });

  it('SAME_PERSON_EDIT only when the policy asks and the approver wrote an edit of the product', () => {
    const own = facts({ editedBy: ['rita@x.com'] });
    expect(blockersOf(own)).toEqual([]);
    const strict = { requireSecondPerson: true };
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

describe('the image facts provider (registered by the image routes)', () => {
  const noRows = async () => ({ rows: [] as Record<string, unknown>[] });
  const db = { query: noRows };
  const schemas = { S: '"app"', results: '"res"' };
  const images: ImageFacts = {
    confirmed: false,
    processing: false,
    selected: 0,
    minimum: 1,
    rightsCleared: true,
    requireRightsCleared: false,
  };

  it('feeds computeBlockers when the caller passes no image facts', async () => {
    registerImageFactsProvider(async () => images);
    try {
      const { blockers } = await computeBlockers(db, schemas, '7891234567895', undefined, { approver: 'a@x.com' });
      expect(blockers.map((b) => b.code)).toEqual(
        expect.arrayContaining(['IMAGES_NOT_CONFIRMED', 'IMAGES_BELOW_MINIMUM'])
      );
    } finally {
      registerImageFactsProvider(undefined);
    }
  });

  it("is asked for this product and run, with the database the caller gave (the approval's own transaction)", async () => {
    const seen: unknown[] = [];
    registerImageFactsProvider(async (client, given, ean, run) => {
      seen.push([client === db, given, ean, run]);
      return undefined;
    });
    try {
      await computeBlockers(
        db,
        schemas,
        '7891234567895',
        { runId: 'r', createdAt: new Date(0), hasContent: true },
        {
          approver: 'a@x.com',
        }
      );
      expect(seen).toEqual([
        [true, schemas, '7891234567895', { runId: 'r', createdAt: new Date(0), hasContent: true }],
      ]);
    } finally {
      registerImageFactsProvider(undefined);
    }
  });

  it('explicit image facts win over the provider; none registered means no image blocker', async () => {
    registerImageFactsProvider(async () => images);
    try {
      const explicit = { ...images, confirmed: true, selected: 1 };
      const { blockers } = await computeBlockers(db, schemas, '7891234567895', undefined, {
        approver: 'a@x.com',
        images: explicit,
      });
      expect(blockers.map((b) => b.code)).not.toEqual(expect.arrayContaining(['IMAGES_NOT_CONFIRMED']));
      expect(blockers.map((b) => b.code)).not.toContain('IMAGES_BELOW_MINIMUM');
    } finally {
      registerImageFactsProvider(undefined);
    }
    const { blockers } = await computeBlockers(db, schemas, '7891234567895', undefined, { approver: 'a@x.com' });
    expect(blockers.map((b) => b.code)).not.toContain('IMAGES_NOT_CONFIRMED');
  });
});
