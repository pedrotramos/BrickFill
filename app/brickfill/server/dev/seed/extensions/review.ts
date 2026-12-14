import type { CoreDataset } from '../dataset';
import type { Layer } from '../layers';
import { insertRows } from '../sql';

const BY = 'rita.reviewer@fixture.example';

/**
 * The review domain (BE-9): one criticality override (the first product's first attribute is CRITICAL in its
 * subcategory), a few accepted checks on the AI values of the first products, and one open rule suggestion.
 */
export function reviewRows(core: CoreDataset) {
  const first = core.enrichments[0]!;
  const firstAttribute = core.attributes.find((attribute) => attribute.ean === first.ean)!;
  const checked = core.enrichments.slice(0, 3).map((enrichment) => ({
    enrichment,
    attribute: core.attributes.find((attribute) => attribute.ean === enrichment.ean)!,
  }));
  return {
    overrides: [
      {
        subcategory_id: first.subcategory_id,
        attribute_id: firstAttribute.attribute_code,
        criticality: 'CRITICAL',
        revision: 1,
        updated_by: BY,
      },
    ],
    checks: checked.map(({ enrichment, attribute }) => ({
      product_ean: enrichment.ean,
      run_id: enrichment.run_id,
      attribute_code: attribute.attribute_code,
      state: 'ACCEPTED',
      by_user: BY,
    })),
    suggestions: [
      {
        scope: 'SUBCATEGORY',
        scope_id: first.subcategory_id,
        attribute_id: null,
        reason_code: 'SOURCE_OUTDATED',
        example_eans: core.enrichments.slice(0, 2).map((enrichment) => enrichment.ean),
        status: 'OPEN',
        created_by: BY,
      },
    ],
  };
}

/** Needs the tables of migration 080_review. */
export const reviewLayer = (core: CoreDataset): Layer => ({
  id: 'review',
  description: 'a criticality override, accepted attribute checks and an open rule suggestion',
  requires: [
    { schema: 'app', table: 'attribute_criticality_override' },
    { schema: 'app', table: 'attribute_check' },
    { schema: 'app', table: 'rule_suggestion' },
  ],
  async apply(db, { schemas }) {
    const rows = reviewRows(core);
    await insertRows(db, `${schemas.app.sql}.attribute_criticality_override`, rows.overrides);
    await insertRows(db, `${schemas.app.sql}.attribute_check`, rows.checks);
    await insertRows(db, `${schemas.app.sql}.rule_suggestion`, rows.suggestions);
  },
});
