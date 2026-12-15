import { describe, expect, it } from 'vitest';
import {
  CreatedRequestSchema,
  PlanSchema,
  budgetLevel,
  confirmBody,
  confirmationState,
  dailyAfter,
  describeChanges,
  followStartedRun,
  newIdempotencyKey,
  planRunCount,
  planTitles,
  replanEans,
  rulesLine,
  skipGroups,
  toEnrichmentRequest,
  type Plan,
} from './enrichment-plan';

const item = (ean: string, title: string | null = null) => ({ ean, title, priority: 0, attempt: 0 });

function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    planId: '7d444840-9dc0-4f1d-8f3c-2a0d6a2f1c11',
    expiresAt: '2026-12-12T10:10:00.000Z',
    willRun: [item('7900000000001', 'Alpha'), item('7900000000002', 'Beta')],
    reopens: [],
    skipped: [],
    reservation: 8,
    estimate: {
      creditsMin: 10,
      creditsMedian: 16,
      creditsMax: 20,
      minutes: 14,
      perProduct: { min: 5, median: 8, max: 10 },
      basis: 'DEFAULT',
      sampleSize: 0,
    },
    limits: { userUsed: 38, userLimit: 100, userRemaining: 62, workspaceUsed: 1000, workspaceBudget: 40000 },
    rules: { instructionsVersion: 7, templateId: 'headphones', templateRevision: 4, templates: [] },
    images: { collectDefault: true },
    scope: { eans: ['7900000000001', '7900000000002'] },
    ...overrides,
  };
}

describe('PlanSchema', () => {
  it('reads what POST /api/enrichment/plan answers and ignores fields it does not know', () => {
    const parsed = PlanSchema.safeParse({ ...plan(), somethingNew: 1 });
    expect(parsed.success).toBe(true);
  });

  it('keeps a skip reason it has never seen, so the dialog can still list it', () => {
    const parsed = PlanSchema.parse({ ...plan(), skipped: [{ ean: '7900000000003', title: null, reason: 'FUTURE' }] });
    expect(parsed.skipped[0]?.reason).toBe('FUTURE');
  });

  it('refuses a body without a plan id or without the three buckets', () => {
    expect(PlanSchema.safeParse({ ...plan(), planId: undefined }).success).toBe(false);
    expect(PlanSchema.safeParse({ ...plan(), willRun: undefined }).success).toBe(false);
  });
});

describe('planRunCount', () => {
  it('counts what runs plus what reopens, never the skipped', () => {
    const p = plan({
      willRun: [item('1'), item('2')],
      reopens: [item('3')],
      skipped: [{ ean: '4', title: null, reason: 'ALREADY_OPEN' }],
    });
    expect(planRunCount(p)).toBe(3);
  });
});

describe('skipGroups', () => {
  it('groups by reason with the products of each, plain reasons before limit reasons', () => {
    const groups = skipGroups(
      plan({
        skipped: [
          { ean: '1', title: 'One', reason: 'USER_LIMIT' },
          { ean: '2', title: null, reason: 'ALREADY_OPEN' },
          { ean: '3', title: null, reason: 'NOT_FOUND' },
          { ean: '4', title: null, reason: 'ALREADY_OPEN' },
          { ean: '5', title: null, reason: 'FUTURE' },
        ],
      })
    );
    expect(groups.map((g) => [g.reason, g.items.length])).toEqual([
      ['NOT_FOUND', 1],
      ['ALREADY_OPEN', 2],
      ['USER_LIMIT', 1],
      ['FUTURE', 1],
    ]);
    expect(groups[1]?.items.map((i) => i.ean)).toEqual(['2', '4']);
  });

  it('is empty when nothing is skipped', () => {
    expect(skipGroups(plan())).toEqual([]);
  });
});

describe('confirmationState', () => {
  it('is ready when everything fits', () => {
    expect(confirmationState(plan(), { reduced: false })).toEqual({ kind: 'ready', canConfirm: true, count: 2 });
  });

  it('keeps the button disabled until the person accepts the reduction when the daily limit cut the list', () => {
    const cut = plan({
      willRun: [item('1'), item('2')],
      skipped: [
        { ean: '3', title: null, reason: 'USER_LIMIT' },
        { ean: '4', title: null, reason: 'USER_LIMIT' },
      ],
      limits: { userUsed: 98, userLimit: 100, userRemaining: 2, workspaceUsed: 0, workspaceBudget: null },
    });
    expect(confirmationState(cut, { reduced: false })).toEqual({
      kind: 'overLimit',
      limit: 'USER_LIMIT',
      canConfirm: false,
      count: 2,
      over: 2,
    });
    expect(confirmationState(cut, { reduced: true })).toMatchObject({ kind: 'ready', canConfirm: true, count: 2 });
  });

  it('names the budget, not the daily limit, when the budget cut the list', () => {
    const cut = plan({
      skipped: [
        { ean: '3', title: null, reason: 'USER_LIMIT' },
        { ean: '4', title: null, reason: 'BUDGET' },
      ],
    });
    expect(confirmationState(cut, { reduced: false })).toMatchObject({ kind: 'overLimit', limit: 'BUDGET' });
  });

  it('blocks with no way to reduce when nothing fits', () => {
    const none = plan({
      willRun: [],
      skipped: [{ ean: '3', title: null, reason: 'USER_LIMIT' }],
      limits: { userUsed: 100, userLimit: 100, userRemaining: 0, workspaceUsed: 0, workspaceBudget: null },
    });
    expect(confirmationState(none, { reduced: true })).toEqual({
      kind: 'blocked',
      limit: 'USER_LIMIT',
      canConfirm: false,
      count: 0,
    });
  });

  it('says there is nothing to run when every product is skipped for a plain reason', () => {
    const none = plan({ willRun: [], skipped: [{ ean: '3', title: null, reason: 'ALREADY_OPEN' }] });
    expect(confirmationState(none, { reduced: false })).toEqual({
      kind: 'nothing',
      canConfirm: false,
      count: 0,
    });
  });
});

describe('limits arithmetic', () => {
  it('adds what runs to what the person used today', () => {
    expect(dailyAfter(plan())).toEqual({ used: 38, after: 40, limit: 100 });
  });

  it('has no daily figure when there is no limit', () => {
    expect(dailyAfter(plan({ limits: { ...plan().limits, userLimit: null, userRemaining: null } }))).toEqual({
      used: 38,
      after: 40,
      limit: null,
    });
  });

  it('classifies the monthly budget: none, ok, warning from 80%, full at 100%', () => {
    const level = (used: number, budget: number | null) =>
      budgetLevel(plan({ limits: { ...plan().limits, workspaceUsed: used, workspaceBudget: budget } }));
    expect(level(0, null)).toBe('none');
    expect(level(7999, 10000)).toBe('ok');
    expect(level(8000, 10000)).toBe('warning');
    expect(level(10000, 10000)).toBe('full');
    expect(level(12000, 10000)).toBe('full');
    expect(level(5, 0)).toBe('full');
  });
});

describe('re-planning', () => {
  it('re-plans on every product the first plan saw when the person drops the reopened ones', () => {
    const p = plan({
      willRun: [item('1')],
      reopens: [item('2')],
      skipped: [{ ean: '3', title: null, reason: 'ALREADY_OPEN' }],
    });
    expect(replanEans(p, { withoutReopens: true })).toEqual(['1', '3']);
    expect(replanEans(p, { withoutReopens: false })).toEqual(['1', '2', '3']);
  });
});

describe('what changed on a 409', () => {
  it('names the product, using the title the person already saw', () => {
    const before = plan({ willRun: [item('1', 'Alpha')] });
    const titles = planTitles(before);
    expect(titles.get('1')).toBe('Alpha');
    expect(
      describeChanges(
        [
          { ean: '1', from: 'WILL_RUN', to: 'ALREADY_OPEN' },
          { ean: '9', from: 'ABSENT', to: 'WILL_RUN' },
        ],
        titles
      )
    ).toEqual([
      { ean: '1', title: 'Alpha', from: 'WILL_RUN', to: 'ALREADY_OPEN' },
      { ean: '9', title: null, from: 'ABSENT', to: 'WILL_RUN' },
    ]);
  });

  it('tolerates a conflict that lists nothing', () => {
    expect(describeChanges([], new Map())).toEqual([]);
  });
});

describe('the confirmation request', () => {
  it('makes a key the server accepts, different for every dialog', () => {
    const a = newIdempotencyKey();
    const b = newIdempotencyKey();
    expect(a).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(a).not.toBe(b);
  });

  it('sends the plan id, the key and the images choice, nothing else', () => {
    expect(confirmBody(plan(), 'bf-key-0001', false)).toEqual({
      planId: '7d444840-9dc0-4f1d-8f3c-2a0d6a2f1c11',
      idempotencyKey: 'bf-key-0001',
      collectImages: false,
    });
  });

  it('turns the 202 answer into the request the screens track', () => {
    const request = toEnrichmentRequest(
      { requestId: '41', id: '41', state: 'QUEUED', eans: ['1', '2'], items: [], collectImages: true, planId: null },
      new Date('2026-12-12T10:00:00Z')
    );
    expect(request).toMatchObject({
      id: '41',
      eans: ['1', '2'],
      state: 'QUEUED',
      requestedAt: '2026-12-12T10:00:00.000Z',
    });
  });
});

describe('rulesLine', () => {
  it('names the one template and the instruction version', () => {
    expect(rulesLine(plan())).toEqual({ templates: 1, templateId: 'headphones', templateRevision: 4, instructions: 7 });
  });

  it('counts the templates when the products use several', () => {
    const p = plan({
      rules: {
        instructionsVersion: null,
        templateId: null,
        templateRevision: null,
        templates: [
          { templateId: 'a', templateRevision: 1, products: 2 },
          { templateId: 'b', templateRevision: 3, products: 1 },
        ],
      },
    });
    expect(rulesLine(p)).toEqual({ templates: 2, templateId: null, templateRevision: null, instructions: null });
  });
});

describe('following a started run', () => {
  const created = CreatedRequestSchema.parse({ id: '42', state: 'QUEUED', eans: ['7900000000011', '7900000000028'] });

  it('registers the request and lands on the run of the request just started', () => {
    const calls: string[] = [];
    followStartedRun(created, {
      onStarted: (request) => calls.push(`started:${request.id}`),
      navigate: (path) => calls.push(`go:${path}`),
    });
    expect(calls).toEqual(['started:42', 'go:/runs/42']);
  });

  it('encodes the id into the path', () => {
    const paths: string[] = [];
    followStartedRun({ ...created, id: 'a/b' }, { onStarted: () => undefined, navigate: (path) => paths.push(path) });
    expect(paths).toEqual(['/runs/a%2Fb']);
  });
});
