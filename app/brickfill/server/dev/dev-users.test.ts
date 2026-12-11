import { describe, expect, it, vi } from 'vitest';
import { reviewer } from '../identity';
import {
  DEV_USERS,
  capabilitiesFor,
  devIdentityMiddleware,
  meResponse,
  resolveDevUser,
  setupDevRoutes,
} from './dev-users';

const req = (headers: Record<string, string | string[]>) => ({
  headers: { ...headers } as Record<string, string | string[] | undefined>,
  header(name: string) {
    const value = this.headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  },
});
const res = () => {
  const out = { statusCode: 200, body: undefined as unknown };
  return Object.assign(out, {
    status(code: number) {
      out.statusCode = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  });
};

describe('fixture users', () => {
  it('are three, synthetic, lower-case and with distinct roles', () => {
    expect(DEV_USERS).toHaveLength(3);
    for (const user of DEV_USERS) expect(user.email).toMatch(/^[a-z.]+@fixture\.example$/);
    expect(new Set(DEV_USERS.map((user) => user.roles.join('+'))).size).toBe(3);
    expect(DEV_USERS.map((user) => user.alias)).toEqual(['reviewer', 'requester', 'admin']);
  });

  it('have distinct daily limits (one unlimited)', () => {
    const limits = DEV_USERS.map((user) => user.dailyProductLimit);
    expect(new Set(limits).size).toBe(3);
    expect(limits).toContain(null);
  });
});

describe('capabilitiesFor (design 4.2)', () => {
  it('reviewer acts and decides, never requests enrichment or edits rules', () => {
    const caps = capabilitiesFor(['REVIEWER']);
    expect(caps).toEqual(
      expect.arrayContaining(['catalog.read', 'audit.read', 'runs.read', 'review.act', 'review.decide'])
    );
    for (const denied of ['enrich.request', 'rules.edit', 'team.manage', 'review.batch'])
      expect(caps).not.toContain(denied);
  });
  it('review.batch needs batch.enabled for reviewers', () => {
    expect(capabilitiesFor(['REVIEWER'], { batchEnabled: true })).toContain('review.batch');
  });
  it('requester only requests (and reads)', () => {
    const caps = capabilitiesFor(['REQUESTER']);
    expect(caps).toContain('enrich.request');
    for (const denied of ['review.act', 'review.decide', 'rules.edit']) expect(caps).not.toContain(denied);
  });
  it('rules editor edits rules', () => {
    expect(capabilitiesFor(['RULES_EDITOR'])).toContain('rules.edit');
  });
  it('admin has everything, roles combine, unknown roles add nothing', () => {
    const admin = capabilitiesFor(['ADMIN']);
    for (const cap of [
      'review.batch',
      'team.manage',
      'budget.manage',
      'audit.export',
      'enrich.cancel.any',
      'rules.edit',
    ]) {
      expect(admin).toContain(cap);
    }
    expect(capabilitiesFor(['REVIEWER', 'REQUESTER'])).toEqual(
      expect.arrayContaining(['review.act', 'enrich.request'])
    );
    expect(capabilitiesFor(['NOPE'])).toEqual([]);
  });
});

describe('resolveDevUser', () => {
  it('uses the reviewer by default, or LOCAL_REVIEWER_EMAIL when it is a fixture user', () => {
    expect(resolveDevUser(undefined, {})).toMatchObject({ user: { alias: 'reviewer' } });
    expect(resolveDevUser(undefined, { LOCAL_REVIEWER_EMAIL: 'ana.admin@fixture.example' })).toMatchObject({
      user: { alias: 'admin' },
    });
    expect(resolveDevUser(undefined, { LOCAL_REVIEWER_EMAIL: 'someone@real.com' })).toMatchObject({
      user: { alias: 'reviewer' },
    });
  });
  it('accepts an alias or the e-mail, case-insensitively and trimmed', () => {
    expect(resolveDevUser(' Admin ', {})).toMatchObject({ user: { alias: 'admin' } });
    expect(resolveDevUser(DEV_USERS[1]!.email.toUpperCase(), {})).toMatchObject({ user: { alias: 'requester' } });
  });
  it.each([['nobody'], ['x@y.com'], ['reviewer,admin'], [['reviewer', 'admin']], ['a'.repeat(5000)], ['']])(
    'rejects %j',
    (value) => {
      expect(resolveDevUser(value as string, {})).toEqual({ error: 'UNKNOWN_DEV_USER' });
    }
  );
});

describe('devIdentityMiddleware', () => {
  it('turns X-Dev-User into the headers the Apps proxy would set, so identity.ts needs no change', () => {
    const request = req({ 'x-dev-user': 'admin', 'x-forwarded-email': 'forged@evil.com' });
    const next = vi.fn();
    devIdentityMiddleware({})(request as never, res() as never, next);
    expect(next).toHaveBeenCalledOnce();
    expect(reviewer(request, { NODE_ENV: 'production' })).toEqual({
      email: DEV_USERS[2]!.email,
      id: DEV_USERS[2]!.id,
    });
  });
  it('switches per request', () => {
    const middleware = devIdentityMiddleware({});
    const first = req({ 'x-dev-user': 'reviewer' });
    const second = req({ 'x-dev-user': 'requester' });
    middleware(first as never, res() as never, vi.fn());
    middleware(second as never, res() as never, vi.fn());
    expect(first.header('x-forwarded-email')).toBe(DEV_USERS[0]!.email);
    expect(second.header('x-forwarded-email')).toBe(DEV_USERS[1]!.email);
  });
  it('answers 400 UNKNOWN_DEV_USER and stops on an unknown user', () => {
    const response = res();
    const next = vi.fn();
    devIdentityMiddleware({})(req({ 'x-dev-user': 'ghost' }) as never, response as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'UNKNOWN_DEV_USER' });
  });
});

describe('GET /api/me', () => {
  it('has the shape of design 4.2 and 4.13: limits.dailyProducts|null, budget.monthly|null, alertPercent, alert', () => {
    const me = meResponse(DEV_USERS[0]!, { batchEnabled: false });
    expect(Object.keys(me).sort()).toEqual(['budget', 'capabilities', 'email', 'limits', 'roles']);
    expect(me.email).toBe(DEV_USERS[0]!.email);
    expect(me.limits).toEqual({ dailyProducts: DEV_USERS[0]!.dailyProductLimit, usedToday: expect.any(Number) });
    expect(me.budget).toEqual({
      monthly: expect.any(Number),
      used: expect.any(Number),
      alertPercent: 80,
      alert: expect.any(Boolean),
    });
  });

  it('registers the identity middleware before the route, only through setupDevRoutes', () => {
    const order: string[] = [];
    const app = {
      use: () => order.push('use'),
      get: (path: string) => order.push(`get ${path}`),
    };
    setupDevRoutes({ server: { extend: (fn: (app: unknown) => void) => fn(app) } } as never, {});
    expect(order).toEqual(['use', 'get /api/me']);
  });
});

describe('GET /api/me for the unlimited user', () => {
  it('reports null, not a number, for "no limit"', () => {
    const me = meResponse(DEV_USERS[2]!);
    expect(me.limits.dailyProducts).toBeNull();
    expect(Object.keys(me.limits).sort()).toEqual(['dailyProducts', 'usedToday']);
    expect(Object.keys(me.budget).sort()).toEqual(['alert', 'alertPercent', 'monthly', 'used']);
  });
});
