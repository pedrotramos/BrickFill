import { describe, expect, it } from 'vitest';
import {
  FALLBACK_PER_PRODUCT,
  buildPlan,
  diffPlans,
  fingerprint,
  type FingerprintInputs,
  type PlanContext,
  type ProductFact,
} from './plan';

/** The plan is pure: facts in, plan out. The SQL that gathers the facts is tested against Postgres (queue.pg.test.ts). */

const product = (ean: string, extra: Partial<ProductFact> = {}): ProductFact => ({
  ean,
  title: `Product ${ean}`,
  found: true,
  active: true,
  open: false,
  workflowState: 'NOT_ENRICHED',
  priority: 0,
  attempt: 0,
  ...extra,
});

const context = (products: ProductFact[], extra: Partial<PlanContext> = {}): PlanContext => ({
  products,
  user: { used: 0, limit: null },
  budget: { monthly: null, used: 0 },
  history: null,
  ...extra,
});

const eans = (items: { ean: string }[]) => items.map((item) => item.ean);

describe('buildPlan: what runs and what is skipped', () => {
  it('sorts every product into willRun, reopens or skipped, with the reason, keeping the order of the request', () => {
    const plan = buildPlan(
      context([
        product('1'),
        product('2', { workflowState: 'APPROVED' }),
        product('3', { found: false, title: null, workflowState: null }),
        product('4', { active: false }),
        product('5', { open: true, workflowState: 'ENRICHING' }),
        product('6', { workflowState: 'AWAITING_REVIEW' }),
        product('7', { workflowState: 'REJECTED' }),
      ])
    );
    expect(eans(plan.willRun)).toEqual(['1']);
    expect(eans(plan.reopens)).toEqual(['2', '6', '7']);
    expect(plan.skipped).toEqual([
      { ean: '3', title: null, reason: 'NOT_FOUND' },
      { ean: '4', title: 'Product 4', reason: 'INACTIVE' },
      { ean: '5', title: 'Product 5', reason: 'ALREADY_OPEN' },
    ]);
  });

  it('a reopened product says which state it leaves, so the screen can warn about reviewed work', () => {
    const plan = buildPlan(context([product('2', { workflowState: 'PUBLISHED' })]));
    expect(plan.reopens[0]).toMatchObject({ ean: '2', fromState: 'PUBLISHED' });
    expect(plan.willRun[0]).toBeUndefined();
  });

  it('an empty request is an empty plan, not an error', () => {
    const plan = buildPlan(context([]));
    expect(plan.willRun).toEqual([]);
    expect(plan.reopens).toEqual([]);
    expect(plan.skipped).toEqual([]);
    expect(plan.estimate).toMatchObject({ creditsMin: 0, creditsMedian: 0, creditsMax: 0, minutes: 0 });
  });

  it('puts the highest priority first (impact), then keeps the request order', () => {
    const plan = buildPlan(context([product('1'), product('2', { priority: 9 }), product('3', { priority: 9 })]));
    expect(eans(plan.willRun)).toEqual(['2', '3', '1']);
  });
});

describe('buildPlan: per-user daily limit', () => {
  it('trims what does not fit, in order, and says USER_LIMIT for each product left out', () => {
    const plan = buildPlan(context([product('1'), product('2'), product('3')], { user: { used: 8, limit: 10 } }));
    expect(eans(plan.willRun)).toEqual(['1', '2']);
    expect(plan.skipped).toEqual([{ ean: '3', title: 'Product 3', reason: 'USER_LIMIT' }]);
    expect(plan.limits).toMatchObject({ userUsed: 8, userLimit: 10, userRemaining: 2 });
  });

  it('a limit of zero skips everything; no limit skips nothing; used above the limit never goes negative', () => {
    expect(buildPlan(context([product('1')], { user: { used: 0, limit: 0 } })).skipped[0]?.reason).toBe('USER_LIMIT');
    expect(buildPlan(context([product('1')], { user: { used: 500, limit: null } })).skipped).toEqual([]);
    const over = buildPlan(context([product('1')], { user: { used: 12, limit: 10 } }));
    expect(over.limits.userRemaining).toBe(0);
    expect(over.willRun).toEqual([]);
  });

  it('reopens and new products share the same allowance', () => {
    const plan = buildPlan(
      context([product('1', { workflowState: 'APPROVED' }), product('2')], { user: { used: 0, limit: 1 } })
    );
    expect(eans(plan.reopens)).toEqual(['1']);
    expect(plan.skipped).toEqual([{ ean: '2', title: 'Product 2', reason: 'USER_LIMIT' }]);
  });

  it('products that are skipped for another reason do not use up the allowance', () => {
    const plan = buildPlan(
      context([product('1', { open: true, workflowState: 'ENRICHING' }), product('2')], {
        user: { used: 0, limit: 1 },
      })
    );
    expect(eans(plan.willRun)).toEqual(['2']);
  });
});

describe('buildPlan: monthly credit budget', () => {
  it('reserves the median per product and skips what would pass the budget (BUDGET)', () => {
    const plan = buildPlan(context([product('1'), product('2'), product('3')], { budget: { monthly: 100, used: 82 } }));
    // 82 + 8 = 90, 90 + 8 = 98, 98 + 8 > 100
    expect(eans(plan.willRun)).toEqual(['1', '2']);
    expect(plan.skipped).toEqual([{ ean: '3', title: 'Product 3', reason: 'BUDGET' }]);
    expect(plan.limits).toMatchObject({ workspaceUsed: 82, workspaceBudget: 100 });
  });

  it('a product that brings the month exactly to the budget still fits', () => {
    expect(eans(buildPlan(context([product('1')], { budget: { monthly: 100, used: 92 } })).willRun)).toEqual(['1']);
    expect(buildPlan(context([product('1')], { budget: { monthly: 100, used: 93 } })).skipped[0]?.reason).toBe(
      'BUDGET'
    );
  });

  it('the daily limit is applied before the budget: a product over both says USER_LIMIT', () => {
    const plan = buildPlan(
      context([product('1'), product('2')], { user: { used: 0, limit: 1 }, budget: { monthly: 8, used: 0 } })
    );
    expect(eans(plan.willRun)).toEqual(['1']);
    expect(plan.skipped).toEqual([{ ean: '2', title: 'Product 2', reason: 'USER_LIMIT' }]);
  });

  it('no budget, no BUDGET', () => {
    expect(buildPlan(context([product('1')], { budget: { monthly: null, used: 9_999_999 } })).skipped).toEqual([]);
  });
});

describe('buildPlan: the estimate', () => {
  it('without history it reserves 8 credits per product, in a range of 5 to 10', () => {
    expect(FALLBACK_PER_PRODUCT).toEqual({ min: 5, median: 8, max: 10 });
    const plan = buildPlan(context([product('1'), product('2'), product('3')]));
    expect(plan.estimate).toMatchObject({
      creditsMin: 15,
      creditsMedian: 24,
      creditsMax: 30,
      basis: 'DEFAULT',
      sampleSize: 0,
      perProduct: { min: 5, median: 8, max: 10 },
    });
    expect(plan.reservation).toBe(8);
  });

  it('with history it takes the median (rounded up) and the spread of the last items', () => {
    const plan = buildPlan(
      context([product('1'), product('2')], {
        history: { sampleSize: 200, min: 3, median: 6.2, max: 14 },
      })
    );
    expect(plan.reservation).toBe(7);
    expect(plan.estimate).toMatchObject({ creditsMin: 6, creditsMedian: 14, creditsMax: 28, basis: 'HISTORY' });
  });

  it('a history that is missing or empty (the job collects no Firecrawl credits yet) falls back to the default', () => {
    const empty = buildPlan(context([product('1')], { history: { sampleSize: 0, min: 0, median: 0, max: 0 } }));
    expect(empty.estimate.basis).toBe('DEFAULT');
    expect(empty.reservation).toBe(8);
  });

  it('counts the minutes in waves of the job concurrency (14 minutes per product)', () => {
    const five = buildPlan(
      context(
        [1, 2, 3, 4, 5].map((n) => product(String(n))),
        { concurrency: 2 }
      )
    );
    expect(five.estimate.minutes).toBe(3 * 14);
  });

  it('only counts what will run, not what is skipped', () => {
    const plan = buildPlan(context([product('1'), product('2', { open: true })]));
    expect(plan.estimate.creditsMedian).toBe(8);
  });
});

describe('fingerprint and diff: what makes a plan stale', () => {
  const base = () => buildPlan(context([product('1'), product('2', { workflowState: 'APPROVED' })]));

  it('is the same for the same facts and changes when a product changes bucket', () => {
    expect(fingerprint(base())).toBe(fingerprint(base()));
    const opened = buildPlan(context([product('1', { open: true }), product('2', { workflowState: 'APPROVED' })]));
    expect(fingerprint(opened)).not.toBe(fingerprint(base()));
  });

  it('does not change with the title, nor with the order the products came in', () => {
    const renamed = buildPlan(
      context([product('2', { workflowState: 'APPROVED', title: 'x' }), product('1', { title: 'y' })])
    );
    expect(fingerprint(renamed)).toBe(fingerprint(base()));
  });

  it('changes when the reservation changes (the median moved)', () => {
    const moved = buildPlan(
      context([product('1'), product('2', { workflowState: 'APPROVED' })], {
        history: { sampleSize: 5, min: 1, median: 2, max: 3 },
      })
    );
    expect(fingerprint(moved)).not.toBe(fingerprint(base()));
  });

  it('lists what changed for the dialog: product, where it was and where it is now', () => {
    const later = buildPlan(
      context([product('1', { open: true, workflowState: 'ENRICHING' }), product('2', { workflowState: 'APPROVED' })])
    );
    expect(diffPlans(base(), later)).toEqual([{ ean: '1', from: 'WILL_RUN', to: 'ALREADY_OPEN' }]);
    expect(diffPlans(base(), base())).toEqual([]);
  });
});

describe('fingerprint: everything the receipt shows or the job will use', () => {
  const products = () => [product('1'), product('2', { workflowState: 'APPROVED' })];
  const inputs = (extra: Partial<FingerprintInputs> = {}): FingerprintInputs => ({
    eans: ['2', '1'],
    collectDefault: true,
    rules: { instructionsVersion: 3, templates: [{ templateId: 'cat-a', templateRevision: 4, products: 2 }] },
    stamp: 'settings:1|category:0|requirements:0|criticality:0',
    ...extra,
  });
  const base = () => fingerprint(buildPlan(context(products())), inputs());

  it('is stable for the same plan and inputs', () => {
    expect(base()).toBe(base());
  });

  it.each([
    ['the instruction version', inputs({ rules: { instructionsVersion: 4, templates: inputs().rules.templates } })],
    [
      'a template revision',
      inputs({
        rules: { instructionsVersion: 3, templates: [{ templateId: 'cat-a', templateRevision: 5, products: 2 }] },
      }),
    ],
    [
      'the template a product matches',
      inputs({
        rules: { instructionsVersion: 3, templates: [{ templateId: 'cat-b', templateRevision: 4, products: 2 }] },
      }),
    ],
    [
      'the settings, category and criticality stamp',
      inputs({ stamp: 'settings:2|category:0|requirements:0|criticality:0' }),
    ],
    ['whether images are collected by default', inputs({ collectDefault: false })],
    ['the set of products', inputs({ eans: ['1', '2', '3'] })],
  ])('changes with %s', (_name, changed) => {
    expect(fingerprint(buildPlan(context(products())), changed)).not.toBe(base());
  });

  it.each([
    ['the daily limit', context(products(), { user: { used: 0, limit: 50 } })],
    ['the monthly budget', context(products(), { budget: { monthly: 100_000, used: 0 } })],
    ['the concurrency (the minutes shown)', context(products(), { concurrency: 1 })],
    [
      'the history behind the estimate',
      context(products(), { history: { sampleSize: 9, min: 5, median: 8, max: 12 } }),
    ],
  ])('changes with %s', (_name, changed) => {
    expect(fingerprint(buildPlan(changed), inputs())).not.toBe(base());
  });

  it('does not change with noise: the order of the products, titles, or how much anybody used so far', () => {
    const noisy = context([product('2', { workflowState: 'APPROVED', title: 'x' }), product('1', { title: 'y' })], {
      user: { used: 3, limit: null },
      budget: { monthly: null, used: 700 },
    });
    expect(fingerprint(buildPlan(noisy), inputs({ eans: ['1', '2'] }))).toBe(base());
  });
});
