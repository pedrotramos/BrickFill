import { describe, expect, it } from 'vitest';
import { eligibilityHashOf } from '../../../batch/eligibility';
import { DEFAULT_BATCH_POLICY } from '../../../batch/policy';
import { drawSample, sampleSize } from '../../../batch/sample';
import { buildCoreDataset } from '../dataset';
import { batchRows } from './batch';
import { reviewRows } from './review';

/**
 * The batch fixture layer (Errata E2). The core dataset already holds the batch category (43 phones that pass every
 * automatic check) and the seeded defect (phone 17: its value contradicts its evidence); the layer adds the batch
 * tables' rows: a batch whose sample, drawn from a fixed seed, contains the defect and judges it, so the release is
 * blocked until it is corrected.
 */
const core = buildCoreDataset();
const rows = batchRows(core);
const { defect, category } = core.showcase.batch;

describe('batch layer rows', () => {
  it('batches the products of the batch category that nothing has touched, at least 40 of them, the defect among them', () => {
    expect(rows.showcase.categoryId).toBe(category);
    expect(rows.items).toHaveLength(40);
    expect(rows.items.map((item) => item.ean)).toContain(defect);
    const touched = new Set([
      ...core.reviews.map((row) => row.product_ean),
      ...core.audit.map((row) => row.product_ean),
      ...core.overrides.map((row) => row.product_ean),
      ...core.issues.map((row) => row.ean),
      ...reviewRows(core).checks.map((row) => row.product_ean),
    ]);
    expect(rows.items.filter((item) => touched.has(item.ean))).toEqual([]);
    expect(new Set(rows.items.map((item) => item.ean)).size).toBe(rows.items.length);
  });

  it('draws the sample from the batch id as seed, so it reproduces, and the defect is in it', () => {
    const { batch, items } = rows;
    expect(batch.seed).toBe(batch.id);
    expect(batch.size).toBe(items.length);
    expect(batch.sample_size).toBe(sampleSize(items.length, DEFAULT_BATCH_POLICY));
    const sample = items.filter((item) => item.is_sample).map((item) => item.ean);
    expect(sample).toEqual(
      drawSample(
        items.map((item) => ({ ean: item.ean, stratum: item.subcategory_id })),
        batch.seed,
        batch.sample_size
      )
    );
    expect(sample).toContain(defect);
  });

  it('judges the whole sample and finds exactly the seeded defect: the release is blocked', () => {
    const sample = rows.items.filter((item) => item.is_sample);
    expect(sample.every((item) => item.sample_verdict !== null)).toBe(true);
    expect(sample.filter((item) => item.sample_verdict === 'DEFECT').map((item) => item.ean)).toEqual([defect]);
    expect(rows.batch).toMatchObject({ state: 'BLOCKED', rule_version: 1 });
    expect(rows.items.filter((item) => !item.is_sample).every((item) => item.sample_verdict === null)).toBe(true);
  });

  it('stores the eligibility hash a release recomputes, so correcting the verdict releases it', () => {
    expect(rows.batch.eligibility_hash).toBe(
      eligibilityHashOf(rows.items.map((item) => ({ ean: item.ean, runId: item.run_id, lastEventId: null })))
    );
  });

  it('turns batch.enabled on for the fixture workspace', () => {
    expect(rows.settings).toEqual({ batch_enabled: true });
  });
});
