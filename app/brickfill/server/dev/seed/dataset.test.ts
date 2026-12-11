import { describe, expect, it } from 'vitest';
import { buildCoreDataset, WORKFLOW_STATES, type WorkflowState } from './dataset';

const data = buildCoreDataset();
const eans = new Set(data.products.map((product) => product.gtin));
const enrichment = new Map(data.enrichments.map((row) => [row.ean, row]));
const review = new Map(data.reviews.map((row) => [row.product_ean, row]));

function gs1CheckDigitOk(code: string): boolean {
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

describe('core fixture dataset', () => {
  it('is deterministic', () => {
    expect(JSON.stringify(buildCoreDataset())).toBe(JSON.stringify(data));
  });

  it('has unique 13-digit GTINs with a valid GS1 check digit and unique product ids', () => {
    expect(eans.size).toBe(data.products.length);
    for (const product of data.products) {
      expect(product.gtin).toMatch(/^\d{13}$/);
      expect(gs1CheckDigitOk(product.gtin), product.gtin).toBe(true);
    }
    expect(new Set(data.products.map((product) => product.product_id)).size).toBe(data.products.length);
  });

  it('is synthetic: reserved domains only, no real people or hosts', () => {
    const text = JSON.stringify(data);
    for (const email of text.match(/[\w.+-]+@[\w.-]+/g) ?? []) expect(email).toMatch(/@fixture\.example$/);
    for (const url of text.match(/https?:\/\/[^\s"\\)]+/g) ?? []) {
      expect(new URL(url).hostname, url).toMatch(/(^|\.)(example\.com|example|test|invalid)$/);
    }
  });

  it('every child row points at a product and, for results, at its current run', () => {
    for (const row of data.enrichments) expect(eans.has(row.ean)).toBe(true);
    for (const row of [...data.attributes, ...data.issues]) {
      expect(enrichment.get(row.ean)?.run_id, row.ean).toBe(row.run_id);
    }
    for (const row of [...data.reviews, ...data.overrides, ...data.audit])
      expect(eans.has('product_ean' in row ? row.product_ean : '')).toBe(true);
    const keys = data.attributes.map((row) => `${row.ean}/${row.run_id}/${row.row_id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('covers all 8 workflow states, each with a product that exists', () => {
    expect([...WORKFLOW_STATES].sort()).toEqual(
      [
        'APPROVED',
        'AWAITING_REVIEW',
        'ENRICHING',
        'IN_REVIEW',
        'NOT_ENRICHED',
        'PUBLISHED',
        'REJECTED',
        'REOPENED',
      ].sort()
    );
    for (const state of WORKFLOW_STATES) {
      expect(data.showcase.states[state].length, state).toBeGreaterThan(0);
      for (const ean of data.showcase.states[state]) expect(eans.has(ean), `${state} ${ean}`).toBe(true);
    }
  });

  it('makes the states derivable at base from the stored facts, or names the layer that completes them', () => {
    const base: Partial<Record<WorkflowState, (ean: string) => boolean>> = {
      NOT_ENRICHED: (ean) => !enrichment.has(ean),
      AWAITING_REVIEW: (ean) =>
        enrichment.has(ean) && !review.has(ean) && !data.audit.some((e) => e.product_ean === ean),
      IN_REVIEW: (ean) =>
        review.get(ean)?.status === 'IN_REVIEW' && review.get(ean)?.run_id === enrichment.get(ean)?.run_id,
      APPROVED: (ean) =>
        review.get(ean)?.status === 'APPROVED' && review.get(ean)?.run_id === enrichment.get(ean)?.run_id,
      REJECTED: (ean) =>
        review.get(ean)?.status === 'REJECTED' && review.get(ean)?.run_id === enrichment.get(ean)?.run_id,
    };
    for (const [state, holds] of Object.entries(base)) {
      for (const ean of data.showcase.states[state as WorkflowState]) expect(holds(ean), `${state} ${ean}`).toBe(true);
      expect(data.showcase.stateLayer[state as WorkflowState]).toBe('core');
    }
    expect(data.showcase.stateLayer).toMatchObject({ ENRICHING: 'runs', PUBLISHED: 'workflow', REOPENED: 'workflow' });
  });

  it('has a REOPENED product: approved on an earlier run, then re-enriched, with a published version', () => {
    const { ean, publishedRunId, currentRunId } = data.showcase.reopened;
    expect(data.showcase.states.REOPENED).toContain(ean);
    expect(review.get(ean)).toMatchObject({ status: 'APPROVED', run_id: publishedRunId });
    expect(enrichment.get(ean)?.run_id).toBe(currentRunId);
    expect(currentRunId).not.toBe(publishedRunId);
  });

  it('has a batch category with at least 40 eligible products and one seeded defect among them', () => {
    const { category, eligible, defect } = data.showcase.batch;
    expect(eligible.length).toBeGreaterThanOrEqual(40);
    expect(eligible).toContain(defect);
    for (const ean of eligible) {
      const row = enrichment.get(ean)!;
      expect(data.products.find((product) => product.gtin === ean)?.category_id).toBe(category);
      expect(row).toMatchObject({ status: 'ENRICHED', error_count: 0 });
      expect(row.quality_score).toBeGreaterThanOrEqual(0.9);
      expect(review.has(ean)).toBe(false);
    }
    // the defect looks fine to every automatic check: only its evidence says the value is wrong
    const evidenceOf = (ean: string) =>
      data.facts.find((row) => row.ean === ean && row.fact_name === 'Storage')!.evidence_json;
    const wrong = data.attributes.find((row) => row.ean === defect && row.attribute_code === 'storage')!;
    expect(wrong.attribute_value).toBe('128 GB');
    expect(evidenceOf(defect)).toContain('256 GB');
    for (const ean of eligible.filter((e) => e !== defect)) {
      const own = data.attributes.find((row) => row.ean === ean && row.attribute_code === 'storage')!;
      expect(evidenceOf(ean)).toContain(own.attribute_value);
    }
  });

  it('names the products used for images: one with candidates, one without', () => {
    const { withCandidates, withoutCandidates } = data.showcase.images;
    expect(eans.has(withCandidates) && eans.has(withoutCandidates)).toBe(true);
    expect(withCandidates).not.toBe(withoutCandidates);
    expect(enrichment.has(withCandidates) && enrichment.has(withoutCandidates)).toBe(true);
  });

  it('gives the 409 scenario a product both reviewers can open (in review, with an audit trail)', () => {
    const ean = data.showcase.conflictPair;
    expect(review.get(ean)?.status).toBe('IN_REVIEW');
    expect(data.audit.filter((event) => event.product_ean === ean).length).toBeGreaterThan(0);
  });
});
