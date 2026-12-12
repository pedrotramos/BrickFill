import { describe, expect, it } from 'vitest';
import {
  ABILITIES,
  ROLE_ORDER,
  budgetStatus,
  limitEffect,
  memberChanges,
  parseBudget,
  parseMembers,
  parseRoster,
  roleAllows,
  toggleRole,
  validateNewMember,
  wouldLoseLastAdmin,
  type Member,
} from './team-model';

const member = (over: Partial<Member> = {}): Member => ({
  email: 'maria.reviewer@fixture.example',
  roles: ['REVIEWER'],
  dailyProductLimit: 50,
  active: true,
  ...over,
});

describe('the role matrix', () => {
  it('lists the four roles in the order the server keeps them', () => {
    expect(ROLE_ORDER).toEqual(['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN']);
  });

  it('gives the administrator every ability and every role the ones it needs', () => {
    for (const ability of ABILITIES) expect(roleAllows('ADMIN', ability.id), ability.id).toBe(true);
    expect(roleAllows('REQUESTER', 'enrich')).toBe(true);
    expect(roleAllows('REQUESTER', 'review')).toBe(false);
    expect(roleAllows('REVIEWER', 'review')).toBe(true);
    expect(roleAllows('RULES_EDITOR', 'rules')).toBe(true);
    expect(roleAllows('REVIEWER', 'team')).toBe(false);
  });

  it('lets everyone read the catalog, runs and audit', () => {
    for (const role of ROLE_ORDER) expect(roleAllows(role, 'read')).toBe(true);
  });
});

describe('changing roles', () => {
  it('adds and removes a role, keeping the canonical order and no duplicates', () => {
    expect(toggleRole(['ADMIN'], 'REVIEWER')).toEqual(['REVIEWER', 'ADMIN']);
    expect(toggleRole(['REVIEWER', 'ADMIN'], 'REVIEWER')).toEqual(['ADMIN']);
    expect(toggleRole([], 'REQUESTER')).toEqual(['REQUESTER']);
  });
});

describe('what a save would send', () => {
  it('is only the people who changed', () => {
    const original = [
      member(),
      member({ email: 'rui.requester@fixture.example', roles: ['REQUESTER'], dailyProductLimit: 20 }),
    ];
    const draft = [original[0]!, { ...original[1]!, dailyProductLimit: 30 }];
    expect(memberChanges(original, draft)).toEqual([draft[1]]);
    expect(memberChanges(original, original)).toEqual([]);
  });

  it('counts a person who is new, and ignores the order of roles', () => {
    const original = [member({ roles: ['REVIEWER', 'REQUESTER'] })];
    const draft = [member({ roles: ['REQUESTER', 'REVIEWER'] }), member({ email: 'new@fixture.example', roles: [] })];
    expect(memberChanges(original, draft).map((m) => m.email)).toEqual(['new@fixture.example']);
  });

  it('refuses to leave the workspace without an active administrator', () => {
    const admin = member({ email: 'ana.admin@fixture.example', roles: ['ADMIN'] });
    const loaded = [admin, member()];
    expect(wouldLoseLastAdmin(loaded, loaded)).toBe(false);
    expect(wouldLoseLastAdmin([{ ...admin, roles: ['REVIEWER'] }, member()], loaded)).toBe(true);
    expect(wouldLoseLastAdmin([{ ...admin, active: false }, member()], loaded)).toBe(true);
    // a workspace that never had an administrator (bootstrap not done) is not made worse by a save
    expect(wouldLoseLastAdmin([member()], [member()])).toBe(false);
  });

  it('validates a new person: an e-mail address, once, in lower case', () => {
    const existing = [member()];
    expect(validateNewMember('not an email', existing)).toBe('INVALID_EMAIL');
    expect(validateNewMember('  ', existing)).toBe('INVALID_EMAIL');
    expect(validateNewMember('Maria.Reviewer@Fixture.Example', existing)).toBe('DUPLICATE');
    expect(validateNewMember('new.person@fixture.example', existing)).toBeNull();
  });
});

describe('the cost of a limit', () => {
  it('states the effect of a daily limit in credits', () => {
    expect(limitEffect(100, 8)).toEqual({ products: 100, credits: 800 });
    expect(limitEffect(null, 8)).toEqual({ products: null, credits: null });
    expect(limitEffect(0, 8)).toEqual({ products: 0, credits: 0 });
  });
});

describe('the monthly budget', () => {
  it('has no state without a budget', () => {
    expect(budgetStatus({ used: 500, monthly: null, alertPercent: 80 })).toMatchObject({
      state: 'unset',
      percent: null,
    });
  });

  it('rounds the percentage and raises the note from the alert percent', () => {
    expect(budgetStatus({ used: 18420, monthly: 40000, alertPercent: 80 })).toMatchObject({
      state: 'ok',
      percent: 46,
      barPercent: 46,
    });
    expect(budgetStatus({ used: 32000, monthly: 40000, alertPercent: 80 })).toMatchObject({
      state: 'alert',
      percent: 80,
    });
    expect(budgetStatus({ used: 31999, monthly: 40000, alertPercent: 80 }).state).toBe('ok');
  });

  it('stops at 100% and keeps the bar full beyond it', () => {
    expect(budgetStatus({ used: 40000, monthly: 40000, alertPercent: 80 })).toMatchObject({
      state: 'exhausted',
      percent: 100,
    });
    expect(budgetStatus({ used: 52000, monthly: 40000, alertPercent: 80 })).toMatchObject({
      state: 'exhausted',
      percent: 130,
      barPercent: 100,
    });
  });

  it('treats a budget of zero as exhausted rather than dividing by it', () => {
    expect(budgetStatus({ used: 0, monthly: 0, alertPercent: 80 }).state).toBe('exhausted');
  });
});

describe('parsing what the server sends', () => {
  it('reads the members, their source and the workspace limits with the version', () => {
    const parsed = parseMembers({
      members: [
        {
          email: 'a@x.example',
          roles: ['ADMIN', 'BOGUS'],
          dailyProductLimit: null,
          active: true,
          source: 'APP',
          updatedBy: 'b@x.example',
          updatedAt: '2026-12-11T00:00:00Z',
        },
        { nope: 1 },
      ],
      limits: {
        defaultDailyProductLimit: 100,
        monthlyCreditBudget: 40000,
        alertPercent: 80,
        defaultRoles: ['REVIEWER'],
        version: 3,
        updatedBy: null,
        updatedAt: null,
      },
    });
    expect(parsed.members).toEqual([{ email: 'a@x.example', roles: ['ADMIN'], dailyProductLimit: null, active: true }]);
    expect(parsed.limits).toMatchObject({
      defaultDailyProductLimit: 100,
      monthlyCreditBudget: 40000,
      alertPercent: 80,
      defaultRoles: ['REVIEWER'],
      version: 3,
    });
  });

  it('survives a body of the wrong shape', () => {
    expect(parseMembers(null)).toEqual({ members: [], limits: null });
    expect(parseBudget('x')).toBeNull();
  });

  it('reads the budget of the month', () => {
    expect(
      parseBudget({
        month: '2026-12',
        monthly: 40000,
        used: 18420,
        reserved: 120,
        alertPercent: 80,
        alert: false,
        medianCredits: 9,
      })
    ).toEqual({
      month: '2026-12',
      monthly: 40000,
      used: 18420,
      reserved: 120,
      alertPercent: 80,
      alert: false,
      medianCredits: 9,
    });
  });
});

describe('the roster everybody can read', () => {
  it('keeps e-mail and known roles, drops what it cannot read, and ignores anything else it was given', () => {
    expect(
      parseRoster({
        members: [
          { email: 'a@x.example', roles: ['REVIEWER', 'BOGUS'], dailyProductLimit: 5 },
          { roles: ['ADMIN'] },
          'nope',
        ],
      })
    ).toEqual([{ email: 'a@x.example', roles: ['REVIEWER'] }]);
    expect(parseRoster(null)).toEqual([]);
    expect(parseRoster({ members: 'x' })).toEqual([]);
  });
});
