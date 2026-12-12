import { eligibilityHashOf } from '../../../batch/eligibility';
import { DEFAULT_BATCH_POLICY, RULE_VERSION } from '../../../batch/policy';
import { drawSample, sampleSize } from '../../../batch/sample';
import type { CoreDataset } from '../dataset';
import { REVIEWER_EMAIL } from '../dataset';
import type { Layer } from '../layers';
import { insertRows } from '../sql';
import { reviewRows } from './review';

const DEFECT_REASON = 'VALUE_CONTRADICTS_SOURCE';

/**
 * The batch of the fixture: every untouched product of the batch category, a sample drawn with a fixed seed that
 * contains the seeded defect, and the verdicts of a reviewer who found it. Pure and deterministic.
 */
export function batchRows(core: CoreDataset) {
  const { category, defect } = core.showcase.batch;
  const touched = new Set([
    ...core.reviews.map((row) => row.product_ean),
    ...core.audit.map((row) => row.product_ean),
    ...core.overrides.map((row) => row.product_ean),
    ...core.issues.map((row) => row.ean),
    // the review layer accepts three attribute checks by hand: a person acted, a rule did not verify them
    ...reviewRows(core).checks.map((row) => row.product_ean),
  ]);
  const eligible = core.enrichments
    .filter((row) => row.category_id === category && !touched.has(row.ean))
    .sort((a, b) => (a.ean < b.ean ? -1 : 1));
  const candidates = eligible.map((row) => ({ ean: row.ean, stratum: row.subcategory_id }));
  const k = sampleSize(eligible.length, DEFAULT_BATCH_POLICY);
  // the first fixed id whose draw contains the defect: the seed is the id, so anyone can replay it
  let id = '';
  for (let n = 1; n < 10_000 && !id; n += 1) {
    const candidate = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    if (drawSample(candidates, candidate, k).includes(defect)) id = candidate;
  }
  if (!id) throw new Error('No fixed batch id draws the seeded defect into the sample');
  const sample = new Set(drawSample(candidates, id, k));
  const items = eligible.map((row) => ({
    batch_id: id,
    ean: row.ean,
    run_id: row.run_id,
    subcategory_id: row.subcategory_id,
    based_on_event_id: null as string | null,
    is_sample: sample.has(row.ean),
    sample_verdict: sample.has(row.ean) ? (row.ean === defect ? 'DEFECT' : 'PASS') : null,
    defect_reason: row.ean === defect ? DEFECT_REASON : null,
    verdict_by: sample.has(row.ean) ? REVIEWER_EMAIL : null,
    verdict_at: sample.has(row.ean) ? '2026-12-09T10:00:00Z' : null,
  }));
  return {
    settings: { batch_enabled: true },
    batch: {
      id,
      category_scope: { categoryId: category },
      created_by: REVIEWER_EMAIL,
      created_at: '2026-12-09T09:00:00Z',
      rule_json: DEFAULT_BATCH_POLICY,
      rule_version: RULE_VERSION,
      seed: id,
      size: items.length,
      sample_size: sample.size,
      state: 'BLOCKED',
      eligibility_hash: eligibilityHashOf(
        items.map((item) => ({ ean: item.ean, runId: item.run_id, lastEventId: null }))
      ),
    },
    items,
    showcase: { categoryId: category, defectEan: defect, batchId: id, eligible: items.length },
  };
}

/** Needs the tables of migration 050_batch and the settings table of the baseline. */
export const batchLayer = (core: CoreDataset): Layer => ({
  id: 'batch',
  description: 'batch.enabled on, and a blocked batch of the batch category whose sample holds the seeded defect',
  requires: [
    { schema: 'app', table: 'batch_approval' },
    { schema: 'app', table: 'batch_approval_item' },
    { schema: 'app', table: 'app_settings' },
  ],
  async apply(db, { schemas }) {
    const rows = batchRows(core);
    await db.query(
      `INSERT INTO ${schemas.app.sql}.app_settings (id, content_language, overrides, updated_by, updated_by_id)
       VALUES (1, 'en', $1::jsonb, $2, 'fixture-user-1')
       ON CONFLICT (id) DO UPDATE SET overrides = ${schemas.app.sql}.app_settings.overrides || EXCLUDED.overrides`,
      [JSON.stringify(rows.settings), REVIEWER_EMAIL]
    );
    await insertRows(db, `${schemas.app.sql}.batch_approval`, [
      {
        ...rows.batch,
        category_scope: JSON.stringify(rows.batch.category_scope),
        rule_json: JSON.stringify(rows.batch.rule_json),
      },
    ]);
    await insertRows(db, `${schemas.app.sql}.batch_approval_item`, rows.items);
  },
});
