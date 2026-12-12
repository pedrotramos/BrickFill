import { describe, expect, it } from 'vitest';
import { drawSample } from '../../../batch/sample';
import { eligibilityHashOf } from '../../../batch/eligibility';
import { buildCoreDataset } from '../dataset';
import { batchRows } from './batch';

/** The batch fixture layer (Errata E2): one category with 40 batch-eligible products and one seeded defect. */
const core = buildCoreDataset();
const rows = batchRows(core);

describe('batch layer rows', () => {
  it('has one category of 41 products, none of them in the core catalog', () => {
    expect(rows.products).toHaveLength(41);
    expect(new Set(rows.products.map((p) => p.category_id))).toEqual(new Set([rows.showcase.categoryId]));
    const coreEans = new Set(core.products.map((p) => p.gtin));
    expect(rows.products.filter((p) => coreEans.has(p.gtin))).toEqual([]);
    expect(new Set(rows.products.map((p) => p.gtin)).size).toBe(41);
    expect(new Set(rows.products.map((p) => p.subcategory_id)).size).toBeGreaterThanOrEqual(3);
  });

  it('makes 40 products eligible by the rules: a result, evidence on every attribute, no issue, nothing done by a person', () => {
    const eans = new Set(rows.enrichments.map((e) => e.ean));
    expect(eans.size).toBe(41);
    expect(rows.issues ?? []).toEqual([]);
    for (const attribute of rows.attributes) {
      expect(JSON.parse(attribute.evidence_urls_json).length, attribute.ean).toBeGreaterThan(0);
      expect(attribute.confidence).toBeGreaterThanOrEqual(0.7);
    }
    expect(rows.showcase.eligible).toBe(40);
  });

  it('seeds one defect the rules cannot see (a wrong value), sampled and judged DEFECT, so the release is blocked', () => {
    const { batch, items, showcase } = rows;
    expect(batch).toMatchObject({ state: 'BLOCKED', size: 41, sample_size: 5, seed: batch.id });
    const sample = items.filter((item) => item.is_sample);
    expect(sample.map((item) => item.ean).sort()).toEqual(
      drawSample(
        items.map((item) => ({ ean: item.ean, stratum: item.subcategory_id })),
        batch.seed,
        5
      )
    );
    expect(sample.map((item) => item.ean)).toContain(showcase.defectEan);
    expect(sample.filter((item) => item.sample_verdict === 'DEFECT').map((item) => item.ean)).toEqual([
      showcase.defectEan,
    ]);
    expect(sample.every((item) => item.sample_verdict !== null)).toBe(true);
  });

  it('stores the eligibility hash the release recomputes, so correcting the verdict releases it', () => {
    const { batch, items } = rows;
    expect(batch.eligibility_hash).toBe(
      eligibilityHashOf(items.map((item) => ({ ean: item.ean, runId: item.run_id, lastEventId: null })))
    );
  });

  it('turns batch.enabled on for the fixture workspace', () => {
    expect(rows.settings.overrides).toEqual({ batch_enabled: true });
  });
});
