import { beforeEach, describe, expect, it } from 'vitest';
import { createAuthz, installAuthz, type Role } from '../authz';
import { recordingAppkit, runChain } from '../authz/test-harness';
import { setupRosterRoutes } from './roster-routes';

const S = '"brickfill_app"';

interface Member {
  email: string;
  roles: Role[];
  active: boolean;
  daily_product_limit?: number | null;
}

/** A fake database: `team_member` rows answer both the caller's own lookup (one parameter) and the roster (none). */
function fakeDb(members: Member[], options: { fail?: boolean } = {}) {
  const queries: { text: string; params: unknown[] }[] = [];
  return {
    queries,
    async query(text: string, params: unknown[] = []) {
      queries.push({ text, params });
      if (/has_editor/.test(text)) return { rows: [{ has_editor: true }] };
      if (/app_limit/.test(text)) return { rows: [] };
      if (/team_member/.test(text) && params.length === 1) {
        const found = members.find((member) => member.email === params[0]);
        return { rows: found ? [{ daily_product_limit: null, ...found }] : [] };
      }
      if (/team_member/.test(text)) {
        if (options.fail) throw new Error('connection refused');
        return {
          rows: members
            .filter((member) => member.active)
            .sort((a, b) => a.email.localeCompare(b.email))
            .map((member) => ({ email: member.email, roles: member.roles, daily_product_limit: 50, updated_by: 'x' })),
        };
      }
      return { rows: [] };
    },
  };
}

const TEAM: Member[] = [
  { email: 'maria.reviewer@fixture.example', roles: ['REVIEWER'], active: true },
  { email: 'rui.requester@fixture.example', roles: ['REQUESTER'], active: true },
  { email: 'edu.editor@fixture.example', roles: ['RULES_EDITOR'], active: true },
  { email: 'ana.admin@fixture.example', roles: ['ADMIN'], active: true },
  { email: 'gone@fixture.example', roles: ['REVIEWER'], active: false },
];

const as = (email: string) => ({ 'x-forwarded-email': email, 'x-forwarded-user': '7' });

async function call(db: ReturnType<typeof fakeDb>, headers: Record<string, string>) {
  installAuthz(createAuthz({ db, schema: S, env: {} }));
  const { appkit, routes } = recordingAppkit(db);
  setupRosterRoutes(appkit as never, {});
  const route = routes.find((r) => r.path === '/api/team/roster' && r.method === 'get');
  expect(route, 'GET /api/team/roster is registered').toBeDefined();
  return runChain(route!.handlers, { headers });
}

describe('GET /api/team/roster', () => {
  beforeEach(() => installAuthz(undefined));

  for (const member of TEAM.filter((m) => m.active)) {
    it(`${member.roles[0]} reads the active members with only e-mail and roles`, async () => {
      const reply = await call(fakeDb(TEAM), as(member.email));
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        members: [
          { email: 'ana.admin@fixture.example', roles: ['ADMIN'] },
          { email: 'edu.editor@fixture.example', roles: ['RULES_EDITOR'] },
          { email: 'maria.reviewer@fixture.example', roles: ['REVIEWER'] },
          { email: 'rui.requester@fixture.example', roles: ['REQUESTER'] },
        ],
      });
    });
  }

  it('never carries limits, usage, budget or who changed what', async () => {
    const reply = await call(fakeDb(TEAM), as('maria.reviewer@fixture.example'));
    const text = JSON.stringify(reply.body);
    for (const word of ['limit', 'Limit', 'usage', 'budget', 'updated', 'source', 'active']) {
      expect(text, word).not.toContain(word);
    }
  });

  it('refuses a request without an identity (401) and a deactivated person (403), without reading the roster', async () => {
    const db = fakeDb(TEAM);
    expect((await call(db, {})).status).toBe(401);
    expect((await call(db, as('gone@fixture.example'))).status).toBe(403);
    expect(db.queries.filter((q) => /ORDER BY/i.test(q.text))).toHaveLength(0);
  });

  it('answers a coded 500 when the database fails, never the raw error', async () => {
    const reply = await call(fakeDb(TEAM, { fail: true }), as('maria.reviewer@fixture.example'));
    expect(reply.status).toBe(500);
    expect(reply.body).toMatchObject({ code: 'TEAM_LOAD_FAILED' });
    expect(JSON.stringify(reply.body)).not.toContain('connection refused');
  });
});
