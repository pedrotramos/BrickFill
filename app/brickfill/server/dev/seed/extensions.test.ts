import { describe, expect, it } from 'vitest';
import { buildCoreDataset } from './dataset';
import { imageRows } from './extensions/images';
import { runRows } from './extensions/runs';
import { reviewRows } from './extensions/review';
import { signalRows } from './extensions/signals';
import { teamRows } from './extensions/team';
import { workflowRows } from './extensions/workflow';
import { DEV_USERS } from '../dev-users';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const core = buildCoreDataset();

describe('workflow layer rows', () => {
  const rows = workflowRows(core);
  it('stamps ever_approved_at on every product that was approved, and publishes the PUBLISHED and REOPENED ones', () => {
    const approved = core.reviews.filter((row) => row.status === 'APPROVED').map((row) => row.product_ean);
    expect(rows.everApproved.map((row) => row.product_ean).sort()).toEqual(approved.sort());
    const published = rows.publications.map((row) => row.ean).sort();
    expect(published).toEqual([...core.showcase.states.PUBLISHED, core.showcase.reopened.ean].sort());
  });
  it('publishes the REOPENED product on the run it was approved, not the current one; PUBLISHED on its current run', () => {
    const reopened = rows.publications.find((row) => row.ean === core.showcase.reopened.ean)!;
    expect(reopened.run_id).toBe(core.showcase.reopened.publishedRunId);
    const review = core.reviews.find((row) => row.product_ean === core.showcase.states.PUBLISHED[0])!;
    const publication = rows.publications.find((row) => row.ean === review.product_ean)!;
    expect(publication).toMatchObject({ run_id: review.run_id, decision_updated_at: review.updated_at });
  });
});

describe('team layer rows', () => {
  const rows = teamRows();
  it('mirrors the three dev users, with the same roles and limits', () => {
    expect(rows.members.map((row) => [row.email, row.roles, row.daily_product_limit])).toEqual(
      DEV_USERS.map((user) => [user.email, user.roles, user.dailyProductLimit])
    );
    expect(rows.limits).toMatchObject({ id: 1, version: 1 });
  });
});

describe('runs layer rows', () => {
  const rows = runRows(core);
  it('has a run in progress whose most advanced item is at stage 3 of 4 (WRITE)', () => {
    const open = rows.requests.find((request) => request.state === 'RUNNING')!;
    const items = rows.items.filter((item) => item.request_key === open.key);
    expect(items.some((item) => item.stage === 'WRITE' && item.state === 'RUNNING')).toBe(true);
    expect(items.every((item) => ['QUEUED', 'RUNNING', 'SUCCEEDED'].includes(item.state))).toBe(true);
    expect(
      core.showcase.states.ENRICHING.every((ean) => items.some((item) => item.ean === ean && item.state === 'RUNNING'))
    ).toBe(true);
  });
  it('has a finished run whose failures carry exactly two different codes', () => {
    const done = rows.requests.find((request) => request.state === 'SUCCEEDED')!;
    const failed = rows.items.filter((item) => item.request_key === done.key && item.state === 'FAILED');
    expect(new Set(failed.map((item) => item.error_code))).toEqual(new Set(['BLANK_SCREENSHOT', 'NO_SOURCES_FOUND']));
    expect(failed.length).toBeGreaterThanOrEqual(2);
  });
  it('never has two open items for one product (the partial unique index would refuse it)', () => {
    const open = rows.items
      .filter((item) => ['QUEUED', 'CLAIMED', 'RUNNING'].includes(item.state))
      .map((item) => item.ean);
    expect(new Set(open).size).toBe(open.length);
  });
});

describe('images layer rows', () => {
  const rows = imageRows(core);
  const spec = JSON.parse(readFileSync(join(__dirname, '../../../../../scripts/dev-fixtures/images.json'), 'utf8')) as {
    products: { key: string; candidates: { file: string; kind: string; width: number; height: number }[] }[];
  };
  it('gives one product five candidates: clean cover, watermark, small, back angle and a background outlier', () => {
    const own = rows.images.filter((row) => row.ean === core.showcase.images.withCandidates);
    expect(own).toHaveLength(5);
    expect(own.map((row) => row.fixture_kind).sort()).toEqual(['back', 'clean', 'outlier', 'small', 'watermark']);
    const small = own.find((row) => row.fixture_kind === 'small')!;
    expect(Math.min(small.width, small.height)).toBeLessThan(800);
    expect(own.find((row) => row.fixture_kind === 'watermark')).toMatchObject({ verdict: 'POOR' });
    expect(own.find((row) => row.fixture_kind === 'clean')).toMatchObject({ verdict: 'GOOD', proposed_position: 1 });
  });
  it('gives another product none', () => {
    expect(rows.images.some((row) => row.ean === core.showcase.images.withoutCandidates)).toBe(false);
  });
  it('agrees with scripts/dev-fixtures/images.json (the source of the generated files)', () => {
    const files = spec.products.flatMap((product) => product.candidates.map((candidate) => candidate.file)).sort();
    expect(rows.images.map((row) => row.fixture_file).sort()).toEqual(files);
    for (const row of rows.images) {
      const candidate = spec.products.flatMap((p) => p.candidates).find((c) => c.file === row.fixture_file)!;
      expect([row.width, row.height, row.fixture_kind]).toEqual([candidate.width, candidate.height, candidate.kind]);
    }
  });
});

describe('signals layer rows', () => {
  const rows = signalRows(core);
  it('covers a subset of the catalog, not all of it', () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(core.products.length);
    for (const row of rows) {
      expect(core.products.some((product) => product.gtin === row.ean && product.product_id === row.product_id)).toBe(
        true
      );
      expect(row.impact_pct).toBeGreaterThanOrEqual(0);
      expect(row.impact_pct).toBeLessThanOrEqual(100);
    }
  });
});

describe('review layer rows', () => {
  const rows = reviewRows(core);
  it('overrides an attribute of a seeded subcategory, checks attributes the products have, and suggests one rule', () => {
    const [override] = rows.overrides;
    expect(core.enrichments.some((e) => e.subcategory_id === override!.subcategory_id)).toBe(true);
    expect(core.attributes.some((a) => a.attribute_code === override!.attribute_id)).toBe(true);
    expect(rows.checks).toHaveLength(3);
    for (const check of rows.checks) {
      expect(
        core.attributes.some(
          (a) => a.ean === check.product_ean && a.run_id === check.run_id && a.attribute_code === check.attribute_code
        )
      ).toBe(true);
    }
    expect(rows.suggestions).toHaveLength(1);
    expect(rows.suggestions[0]!.example_eans.every((ean) => core.products.some((p) => p.gtin === ean))).toBe(true);
  });
});
