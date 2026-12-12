import { describe, expect, it } from 'vitest';
import { capabilitiesFor, type Role } from './capabilities';
import { requireCapability, type Authz } from './index';
import { runChain } from './test-harness';

const HEADERS = { 'x-forwarded-email': 'Rita@Example.com', 'x-forwarded-user': '7' };

function fakeAuthz(roles: Role[], extra: { active?: boolean; fail?: boolean } = {}): Authz {
  return {
    access: async (email: string) => {
      if (extra.fail) throw new Error('database down');
      const active = extra.active ?? true;
      return {
        email,
        roles: active ? roles : [],
        capabilities: active ? capabilitiesFor(roles) : [],
        member: true,
        active,
      };
    },
  } as unknown as Authz;
}

const run = (guard: ReturnType<typeof requireCapability>, headers: Record<string, string> = HEADERS) =>
  runChain([guard, ((_req: unknown, _res: unknown, next: () => void) => next()) as never], { headers });

describe('requireCapability', () => {
  it('is tagged with its capability so the route table can see it', () => {
    expect(requireCapability('rules.edit').capability).toBe('rules.edit');
  });

  it('lets a holder through and leaves the access on res.locals', async () => {
    const reply = await run(requireCapability('review.act', { authz: fakeAuthz(['REVIEWER']) }));
    expect(reply.passed).toBe(true);
    expect(reply.locals.access).toMatchObject({ email: 'rita@example.com', roles: ['REVIEWER'] });
  });

  it('answers 401 UNIDENTIFIED_USER without identity or with an invalid e-mail, and never calls the handler', async () => {
    const guard = requireCapability('review.act', { authz: fakeAuthz(['ADMIN']) });
    for (const headers of [
      {},
      { ...HEADERS, 'x-forwarded-email': 'nobody' },
      { ...HEADERS, 'x-forwarded-email': 'a@b@c' },
    ]) {
      const reply = await run(guard, headers);
      expect(reply.status).toBe(401);
      expect(reply.body).toMatchObject({ code: 'UNIDENTIFIED_USER' });
      expect(reply.passed).toBe(false);
    }
  });

  it('answers 403 FORBIDDEN naming the capability to a user who lacks it', async () => {
    const reply = await run(requireCapability('rules.edit', { authz: fakeAuthz(['REVIEWER', 'REQUESTER']) }));
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ code: 'FORBIDDEN', capability: 'rules.edit' });
    expect(reply.passed).toBe(false);
  });

  it("uses the route's own forbidden code when it has one (the client already translates it)", async () => {
    const guard = requireCapability('rules.edit', {
      authz: fakeAuthz(['REVIEWER']),
      forbiddenCode: 'SETTINGS_FORBIDDEN',
    });
    expect((await run(guard)).body).toMatchObject({ code: 'SETTINGS_FORBIDDEN' });
  });

  it('refuses a deactivated member', async () => {
    const reply = await run(requireCapability('review.act', { authz: fakeAuthz(['REVIEWER'], { active: false }) }));
    expect(reply.status).toBe(403);
  });

  it('fails closed (503 AUTHZ_UNAVAILABLE) when the role lookup fails or the service is not installed', async () => {
    const broken = await run(requireCapability('review.act', { authz: fakeAuthz(['ADMIN'], { fail: true }) }));
    expect(broken.status).toBe(503);
    expect(broken.body).toMatchObject({ code: 'AUTHZ_UNAVAILABLE' });
    const missing = await run(requireCapability('review.act'));
    expect(missing.status).toBe(503);
    expect(missing.passed).toBe(false);
  });
});
