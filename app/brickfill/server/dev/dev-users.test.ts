import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewer } from '../identity';
import { overrideLimiterKey, rateLimit } from '../security/rate-limit';
import {
  DEV_USERS,
  capabilitiesFor,
  devIdentityMiddleware,
  devLimiterKey,
  installDevLimiterKey,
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

describe('setupDevRoutes', () => {
  it('registers only the identity switch: GET /api/me is the production route, answered from team_member', () => {
    const order: string[] = [];
    const app = {
      use: () => order.push('use'),
      get: (path: string) => order.push(`get ${path}`),
    };
    setupDevRoutes({ server: { extend: (fn: (app: unknown) => void) => fn(app) } } as never, {});
    expect(order).toEqual(['use']);
  });
});

describe('the rate-limit key in development', () => {
  afterEach(() => overrideLimiterKey(undefined));

  const asking = (devUser: string | undefined, ip = '10.0.0.1') => {
    const headers: Record<string, string> = devUser === undefined ? {} : { 'x-dev-user': devUser };
    return {
      method: 'POST',
      path: '/api/enrichment/requests',
      ip,
      header: (name: string) => headers[name.toLowerCase()],
    };
  };
  const status = (middleware: ReturnType<typeof rateLimit>, request: ReturnType<typeof asking>) => {
    let code = 200;
    const res = { setHeader: () => undefined, status: (c: number) => ((code = c), res), json: () => undefined };
    middleware(request as never, res as never, () => undefined);
    return code;
  };
  const spend = (middleware: ReturnType<typeof rateLimit>, request: ReturnType<typeof asking>) => {
    for (let i = 0; i < 10; i += 1) status(middleware, request);
  };

  it('keys by the fixture user, so each user has a bucket of their own', () => {
    expect(installDevLimiterKey({ NODE_ENV: 'development' })).toBe(true);
    const middleware = rateLimit({ now: () => 0 });
    spend(middleware, asking('admin'));
    expect(status(middleware, asking('admin'))).toBe(429);
    expect(status(middleware, asking('reviewer'))).toBe(200);
    // an alias and the e-mail of the same user share the bucket
    expect(status(middleware, asking('ana.admin@fixture.example'))).toBe(429);
  });

  it('falls back to the address when the header is absent, unknown or too long', () => {
    expect(devLimiterKey({ header: (() => undefined) as never })).toBeUndefined();
    expect(devLimiterKey({ header: (() => 'ghost') as never })).toBeUndefined();
    expect(devLimiterKey({ header: (() => 'a'.repeat(5000)) as never })).toBeUndefined();
    installDevLimiterKey({ NODE_ENV: 'development' });
    const middleware = rateLimit({ now: () => 0 });
    spend(middleware, asking('ghost'));
    expect(status(middleware, asking(undefined))).toBe(429); // the same address
    expect(status(middleware, asking('ghost', '10.0.0.2'))).toBe(200);
  });

  it.each(['production', 'test', undefined, 'Development', 'development '])(
    'is not installed when NODE_ENV is %j',
    (nodeEnv) => {
      expect(installDevLimiterKey({ NODE_ENV: nodeEnv })).toBe(false);
      const middleware = rateLimit({ now: () => 0 });
      spend(middleware, asking('admin'));
      expect(status(middleware, asking('reviewer'))).toBe(429);
    }
  );
});
