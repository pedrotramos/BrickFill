import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { runMigrations } from '../db/migrate';
import { teamLayer, teamRows } from '../dev/seed/extensions/team';
import { DEV_USERS } from '../dev/dev-users';
import { setupMeRoutes } from '../routes/me-routes';
import { setupTeamRoutes } from '../routes/team-routes';
import { createAuthz, installAuthz, type Authz } from './index';
import { recordingAppkit, runChain, type Method, type RecordedRoute } from './test-harness';

/**
 * BE-4 on a real Postgres: migration 020_team, bootstrap, roles, the team routes, limits and budget. Runs when
 * BRICKFILL_TEST_PG=1 with discrete BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD (a throwaway database;
 * never a URL). Skipped without the flag.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');

const as = (email: string, id = '1') => ({ 'x-forwarded-email': email, 'x-forwarded-user': id });
const ADMIN = as('ana@x.com', 'u-ana');
const ADMIN2 = as('bia@x.com', 'u-bia');
const REVIEWER = as('rita@x.com', 'u-rita');
const STRANGER = as('stranger@x.com', 'u-str');

describe.skipIf(!enabled)('roles, limits and budget on Postgres', () => {
  const tag = `bfr_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  let pool: pg.Pool;
  let clock = new Date('2026-12-10T15:00:00Z').getTime();
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;

  let authz: Authz;
  let routes: RecordedRoute[];
  const env: NodeJS.ProcessEnv = {
    LAKEBASE_APP_SCHEMA: schemas.app.name,
    APP_ADMINS: 'ana@x.com, bia@x.com',
    SETTINGS_EDITORS: 'edu@x.com',
    TIMEZONE_ID: 'America/Sao_Paulo',
  };

  async function mount(config: NodeJS.ProcessEnv = env, extra: { batchOn?: boolean } = {}) {
    authz = createAuthz({
      db: pool,
      schema: A,
      env: config,
      now: () => clock,
      ...(extra.batchOn ? { batchEnabled: () => true, batchEnabledNow: async () => true } : {}),
    });
    installAuthz(authz);
    await authz.bootstrap();
    const lakebase = { query: (t: string, p?: unknown[]) => pool.query(t, p), pool };
    const recorded = recordingAppkit(lakebase);
    setupTeamRoutes(recorded.appkit as never, authz, { env: config, now: () => new Date(clock) });
    setupMeRoutes(recorded.appkit as never, authz, { env: config, now: () => new Date(clock) });
    routes = recorded.routes;
  }

  async function call(method: Method, path: string, headers: Record<string, string>, body?: unknown) {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return runChain(route.handlers, { headers, body });
  }
  const put = (path: string, headers: Record<string, string>, body: unknown) => call('put', path, headers, body);
  const get = (path: string, headers: Record<string, string>) => call('get', path, headers);

  async function reset() {
    await pool.query(`TRUNCATE ${A}.team_member`);
    await pool.query(`DELETE FROM ${A}.app_limit`);
    await pool.query(`DROP TRIGGER IF EXISTS audit_event_append_only ON ${A}.audit_event`);
    // work_item is the real table of 030_runs (BE-6) and references enrichment_request: these tests exercise the
    // legacy shape (no queue table) and their own stand-in, so it goes first
    await pool.query(`DROP TABLE IF EXISTS ${A}.work_item`);
    await pool.query(`TRUNCATE ${A}.audit_event, ${A}.enrichment_request RESTART IDENTITY`);
    await pool.query(
      `CREATE TRIGGER audit_event_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON ${A}.audit_event
       FOR EACH STATEMENT EXECUTE FUNCTION ${A}.reject_event_change()`
    );
    await pool.query(`DROP TABLE IF EXISTS ${A}.work_item`);
    clock = new Date('2026-12-10T15:00:00Z').getTime();
  }

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 6,
    });
    await runMigrations(pool, { directory: migrationsDir, schemas });
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${A}, ${schemas.results.sql}, ${schemas.serving.sql} CASCADE`);
    await pool.end();
  });
  beforeEach(async () => {
    await reset();
    await mount();
  });

  describe('migration 020_team', () => {
    it('creates team_member and app_limit and is safe to run again', async () => {
      const again = await runMigrations(pool, { directory: migrationsDir, schemas });
      expect(again.applied).toEqual([]);
      expect(again.skipped).toContain('020_team');
      await expect(
        pool.query(`INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('Up@X.com', '{}', 'm')`)
      ).rejects.toThrow();
      await expect(
        pool.query(`INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('a@x.com', '{ROOT}', 'm')`)
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${A}.team_member (email, roles, daily_product_limit, updated_by) VALUES ('b@x.com', '{ADMIN}', -1, 'm')`
        )
      ).rejects.toThrow();
      await expect(pool.query(`INSERT INTO ${A}.app_limit (id, updated_by) VALUES (2, 'm')`)).rejects.toThrow();
    });
  });

  describe('bootstrap', () => {
    it('seeds ADMIN from APP_ADMINS and RULES_EDITOR from both editor lists, as ENV_SEED', async () => {
      await reset();
      await mount({ ...env, AGENT_INSTRUCTIONS_EDITORS: 'edu@x.com, fay@x.com', APP_ADMINS: 'ANA@x.com' });
      const members = await rows(`SELECT email, roles, source, active FROM ${A}.team_member ORDER BY email`);
      expect(members).toEqual([
        { email: 'ana@x.com', roles: ['ADMIN'], source: 'ENV_SEED', active: true },
        { email: 'edu@x.com', roles: ['RULES_EDITOR'], source: 'ENV_SEED', active: true },
        { email: 'fay@x.com', roles: ['RULES_EDITOR'], source: 'ENV_SEED', active: true },
      ]);
      expect((await rows(`SELECT default_roles FROM ${A}.app_limit WHERE id = 1`))[0]!.default_roles).toEqual([
        'REVIEWER',
        'REQUESTER',
      ]);
    });

    it('is idempotent and never overwrites what an admin changed in the app', async () => {
      await put('/api/team/members', ADMIN, {
        members: [{ email: 'edu@x.com', roles: ['REVIEWER'], dailyProductLimit: null, active: true }],
      });
      await authz.bootstrap();
      await authz.bootstrap();
      expect(await rows(`SELECT roles, source FROM ${A}.team_member WHERE email = 'edu@x.com'`)).toEqual([
        { roles: ['REVIEWER'], source: 'APP' },
      ]);
      expect((await rows(`SELECT count(*)::int AS n FROM ${A}.team_member`))[0]!.n).toBe(3);
    });
  });

  describe('roles at request time', () => {
    it('gives a member the roles of the row, case-insensitively, and a stranger the default roles', async () => {
      expect((await authz.access('ANA@X.COM')).roles).toEqual(['ADMIN']);
      const stranger = await authz.access('stranger@x.com');
      expect(stranger).toMatchObject({ member: false, active: true, roles: ['REVIEWER', 'REQUESTER'] });
      expect(stranger.capabilities).not.toContain('rules.edit');
    });

    it('honours default_roles, and an empty list closes the team to strangers', async () => {
      await put('/api/team/limits', ADMIN, {
        defaultRoles: [],
        defaultDailyProductLimit: null,
        monthlyCreditBudget: null,
        alertPercent: 80,
        expectedVersion: 1,
      });
      const stranger = await authz.access('stranger@x.com');
      expect(stranger.roles).toEqual([]);
      expect(stranger.capabilities).toEqual([]);
      expect((await authz.access('ana@x.com')).capabilities).toContain('team.manage');
    });

    it('a deactivated member has no roles, not even the defaults', async () => {
      await put('/api/team/members', ADMIN, {
        members: [{ email: 'rita@x.com', roles: ['REVIEWER'], dailyProductLimit: null, active: false }],
      });
      expect(await authz.access('rita@x.com')).toMatchObject({ active: false, roles: [], capabilities: [] });
    });

    it('caches roles for 15 s and forgets them at once after a team write', async () => {
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('late@x.com', '{ADMIN}', 'test')`
      );
      expect((await authz.access('late@x.com')).member).toBe(true);
      await pool.query(`UPDATE ${A}.team_member SET roles = '{REQUESTER}' WHERE email = 'late@x.com'`);
      expect((await authz.access('late@x.com')).roles).toEqual(['ADMIN']);
      clock += 14_000;
      expect((await authz.access('late@x.com')).roles).toEqual(['ADMIN']);
      clock += 2_000;
      expect((await authz.access('late@x.com')).roles).toEqual(['REQUESTER']);
      await put('/api/team/members', ADMIN, {
        members: [{ email: 'late@x.com', roles: ['REVIEWER'], dailyProductLimit: null, active: true }],
      });
      expect((await authz.access('late@x.com')).roles).toEqual(['REVIEWER']);
    });

    it('fails closed when nothing is configured: no rules editor, a flag in /api/me', async () => {
      await reset();
      await mount({ LAKEBASE_APP_SCHEMA: schemas.app.name });
      expect(await authz.rulesEditingClosed()).toBe(true);
      const me = await get('/api/me', REVIEWER);
      expect(me.body).toMatchObject({ email: 'rita@x.com', setup: { rulesEditingClosed: true } });
      expect((me.body as { capabilities: string[] }).capabilities).not.toContain('rules.edit');
      await mount();
      expect(await authz.rulesEditingClosed()).toBe(false);
      expect((await get('/api/me', REVIEWER)).body).toMatchObject({ setup: { rulesEditingClosed: false } });
    });

    it('the three fixture users resolve to their roles once the team layer has run', async () => {
      await reset();
      await mount({ LAKEBASE_APP_SCHEMA: schemas.app.name });
      await pool.query(`DELETE FROM ${A}.app_limit`); // the layer writes the limits row bootstrap already made
      await pool.query('BEGIN');
      await teamLayer.apply(pool, { schemas, profile: 'full', reset: false });
      await pool.query('COMMIT');
      authz.invalidate();
      for (const user of DEV_USERS) {
        const me = await get('/api/me', as(user.email.toUpperCase(), user.id));
        expect(me.body, user.alias).toMatchObject({ email: user.email, roles: user.roles });
      }
      expect(teamRows().members).toHaveLength(3);
      expect(await authz.rulesEditingClosed()).toBe(false);
    });
  });

  describe('GET /api/me', () => {
    it('has the agreed shape', async () => {
      const me = await get('/api/me', REVIEWER);
      expect(me.status).toBe(200);
      expect(me.body).toEqual({
        email: 'rita@x.com',
        roles: ['REVIEWER', 'REQUESTER'],
        capabilities: expect.arrayContaining(['catalog.read', 'review.act', 'enrich.request']),
        limits: { dailyProducts: null, usedToday: 0 },
        budget: { monthly: null, used: 0, alertPercent: 80, alert: false },
        setup: { rulesEditingClosed: false, batchEnabled: false },
      });
    });
    it('reads the roles fresh, never from the 15 s cache, so the batch capability follows a role change at once (both ways)', async () => {
      await mount(env, { batchOn: true });
      await pool.query(
        `INSERT INTO ${A}.team_member (email, roles, updated_by) VALUES ('flip@x.com', '{REVIEWER}', 'test')
           ON CONFLICT (email) DO UPDATE SET roles = '{REVIEWER}'`
      );
      const FLIP = as('flip@x.com', 'u-flip');
      const mine = async () => (await get('/api/me', FLIP)).body as { roles: string[]; capabilities: string[] };
      expect((await mine()).capabilities).toContain('review.batch');
      expect((await authz.access('flip@x.com')).roles).toEqual(['REVIEWER']); // primes the role cache
      await pool.query(`UPDATE ${A}.team_member SET roles = '{REQUESTER}' WHERE email = 'flip@x.com'`);
      expect((await authz.access('flip@x.com')).roles).toEqual(['REVIEWER']); // the cache still believes it
      const demoted = await mine();
      expect(demoted.roles).toEqual(['REQUESTER']);
      expect(demoted.capabilities).not.toContain('review.batch');
      await pool.query(`UPDATE ${A}.team_member SET roles = '{REVIEWER}' WHERE email = 'flip@x.com'`);
      expect((await authz.access('flip@x.com')).roles).toEqual(['REQUESTER']); // stale the other way
      const promoted = await mine();
      expect(promoted.roles).toEqual(['REVIEWER']);
      expect(promoted.capabilities).toContain('review.batch');
    });
    it('is 401 without identity and for an invalid e-mail', async () => {
      expect((await get('/api/me', {})).status).toBe(401);
      expect((await get('/api/me', as('a@b@c'))).status).toBe(401);
    });
    it('reports the member limit, else the workspace default, and what was used today in the workspace time zone', async () => {
      await put('/api/team/limits', ADMIN, {
        defaultDailyProductLimit: 30,
        monthlyCreditBudget: null,
        alertPercent: 80,
        defaultRoles: ['REVIEWER', 'REQUESTER'],
        expectedVersion: 1,
      });
      expect(((await get('/api/me', REVIEWER)).body as { limits: unknown }).limits).toEqual({
        dailyProducts: 30,
        usedToday: 0,
      });
      await put('/api/team/members', ADMIN, {
        members: [{ email: 'rita@x.com', roles: ['REVIEWER'], dailyProductLimit: 5, active: true }],
      });
      // 2026-12-10 15:00Z is 12:00 in São Paulo: "today" began at 03:00Z. 02:00Z is yesterday there, 04:00Z is today.
      await pool.query(
        `INSERT INTO ${A}.enrichment_request (run_id, product_eans, requested_by, requested_by_id, requested_at, state) VALUES
           (1, '{1,2}', 'rita@x.com', 'u', '2026-12-10T04:00:00Z', 'SUCCEEDED'),
           (2, '{2,3}', 'rita@x.com', 'u', '2026-12-10T05:00:00Z', 'QUEUED'),
           (3, '{9}', 'rita@x.com', 'u', '2026-12-10T02:00:00Z', 'SUCCEEDED'),
           (4, '{8}', 'rita@x.com', 'u', '2026-12-10T06:00:00Z', 'CANCELLED'),
           (5, '{7}', 'other@x.com', 'u', '2026-12-10T06:00:00Z', 'SUCCEEDED')`
      );
      expect(((await get('/api/me', REVIEWER)).body as { limits: unknown }).limits).toEqual({
        dailyProducts: 5,
        usedToday: 3,
      });
    });
  });

  describe('GET and PUT /api/team/members', () => {
    it('lists members and limits for an admin, 403 for anyone else', async () => {
      const ok = await get('/api/team/members', ADMIN);
      expect(ok.status).toBe(200);
      expect((ok.body as { members: { email: string }[] }).members.map((m) => m.email)).toEqual([
        'ana@x.com',
        'bia@x.com',
        'edu@x.com',
      ]);
      expect(ok.body).toMatchObject({ limits: { defaultRoles: ['REVIEWER', 'REQUESTER'], version: 1 } });
      for (const who of [REVIEWER, STRANGER, as('edu@x.com')])
        expect((await get('/api/team/members', who)).status).toBe(403);
    });

    it('upserts, lower-cases, stores the author and answers with the members', async () => {
      const reply = await put('/api/team/members', ADMIN, {
        members: [
          {
            email: ' New.Person@X.com ',
            roles: ['REQUESTER', 'REVIEWER', 'REQUESTER'],
            dailyProductLimit: 10,
            active: true,
          },
        ],
      });
      expect(reply.status).toBe(200);
      expect(
        await rows(
          `SELECT email, roles, daily_product_limit, active, source, updated_by FROM ${A}.team_member WHERE email = 'new.person@x.com'`
        )
      ).toEqual([
        {
          email: 'new.person@x.com',
          roles: ['REVIEWER', 'REQUESTER'],
          daily_product_limit: 10,
          active: true,
          source: 'APP',
          updated_by: 'ana@x.com',
        },
      ]);
    });

    it.each([
      ['no body', undefined],
      ['members not a list', { members: 'x' }],
      ['an empty list', { members: [] }],
      [
        '201 members',
        {
          members: Array.from({ length: 201 }, (_, i) => ({
            email: `m${i}@x.com`,
            roles: [],
            dailyProductLimit: null,
            active: true,
          })),
        },
      ],
      ['an invalid e-mail', { members: [{ email: 'nope', roles: ['ADMIN'], dailyProductLimit: null, active: true }] }],
      ['two @', { members: [{ email: 'a@b@c.com', roles: ['ADMIN'], dailyProductLimit: null, active: true }] }],
      ['an unknown role', { members: [{ email: 'a@x.com', roles: ['ROOT'], dailyProductLimit: null, active: true }] }],
      [
        'a lower-case role',
        { members: [{ email: 'a@x.com', roles: ['admin'], dailyProductLimit: null, active: true }] },
      ],
      ['a negative limit', { members: [{ email: 'a@x.com', roles: [], dailyProductLimit: -1, active: true }] }],
      ['a fractional limit', { members: [{ email: 'a@x.com', roles: [], dailyProductLimit: 1.5, active: true }] }],
      ['a huge limit', { members: [{ email: 'a@x.com', roles: [], dailyProductLimit: 1e12, active: true }] }],
      ['a string limit', { members: [{ email: 'a@x.com', roles: [], dailyProductLimit: '5', active: true }] }],
      [
        'an extra field',
        { members: [{ email: 'a@x.com', roles: [], dailyProductLimit: null, active: true, source: 'ENV_SEED' }] },
      ],
      [
        'the same person twice',
        {
          members: [
            { email: 'a@x.com', roles: [], dailyProductLimit: null, active: true },
            { email: 'A@x.com', roles: [], dailyProductLimit: null, active: true },
          ],
        },
      ],
    ])('refuses %s with 400 INVALID_TEAM and changes nothing', async (_name, body) => {
      const before = await rows(`SELECT * FROM ${A}.team_member ORDER BY email`);
      const reply = await put('/api/team/members', ADMIN, body);
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_TEAM' });
      expect(await rows(`SELECT * FROM ${A}.team_member ORDER BY email`)).toEqual(before);
    });

    it('is 403 for a non-admin and does not touch the table', async () => {
      const reply = await put('/api/team/members', REVIEWER, {
        members: [{ email: 'rita@x.com', roles: ['ADMIN'], dailyProductLimit: null, active: true }],
      });
      expect(reply.status).toBe(403);
      expect((await rows(`SELECT 1 FROM ${A}.team_member WHERE email = 'rita@x.com'`)).length).toBe(0);
    });

    it('audits every change with before and after, the actor and one event per person, and nothing for a no-op', async () => {
      const member = { email: 'rita@x.com', roles: ['REVIEWER'], dailyProductLimit: 7, active: true };
      await put('/api/team/members', ADMIN, { members: [member], reason: 'New hire' });
      await put('/api/team/members', ADMIN, { members: [member] });
      await put('/api/team/members', ADMIN, { members: [{ ...member, roles: ['REVIEWER', 'REQUESTER'] }] });
      const events = await rows(
        `SELECT event_type, object_kind, object_id, actor, actor_id, actor_type, reason, before_value, after_value
         FROM ${A}.audit_event WHERE event_type = 'TEAM_MEMBER_CHANGED' ORDER BY id`
      );
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        object_kind: 'TEAM_MEMBER',
        object_id: 'rita@x.com',
        actor: 'ana@x.com',
        actor_id: 'u-ana',
        actor_type: 'PERSON',
        reason: 'New hire',
        before_value: null,
      });
      expect(JSON.parse(events[0]!.after_value as string)).toMatchObject({
        roles: ['REVIEWER'],
        dailyProductLimit: 7,
        active: true,
      });
      expect(JSON.parse(events[1]!.before_value as string)).toMatchObject({ roles: ['REVIEWER'] });
      expect(JSON.parse(events[1]!.after_value as string)).toMatchObject({ roles: ['REVIEWER', 'REQUESTER'] });
    });
  });

  describe('the last ADMIN', () => {
    const one = (email: string, roles: string[], active = true) => ({
      members: [{ email, roles, dailyProductLimit: null, active }],
    });

    it('cannot lose the role or be deactivated: 409 LAST_ADMIN, nothing written, no event', async () => {
      await pool.query(`UPDATE ${A}.team_member SET active = FALSE WHERE email = 'bia@x.com'`);
      authz.invalidate();
      for (const body of [one('ana@x.com', ['REVIEWER']), one('ana@x.com', ['ADMIN'], false), one('ana@x.com', [])]) {
        const reply = await put('/api/team/members', ADMIN, body);
        expect(reply.status).toBe(409);
        expect(reply.body).toMatchObject({ code: 'LAST_ADMIN' });
      }
      expect(await rows(`SELECT roles, active FROM ${A}.team_member WHERE email = 'ana@x.com'`)).toEqual([
        { roles: ['ADMIN'], active: true },
      ]);
      expect(
        (await rows(`SELECT count(*)::int AS n FROM ${A}.audit_event WHERE event_type = 'TEAM_MEMBER_CHANGED'`))[0]!.n
      ).toBe(0);
    });

    it('may be demoted when another active ADMIN remains, and in one request that promotes the replacement', async () => {
      expect((await put('/api/team/members', ADMIN, one('bia@x.com', ['REVIEWER']))).status).toBe(200);
      expect(
        (
          await put('/api/team/members', ADMIN, {
            members: [...one('ana@x.com', ['REVIEWER']).members, ...one('cat@x.com', ['ADMIN']).members],
          })
        ).status
      ).toBe(200);
      expect(
        (await rows(`SELECT email FROM ${A}.team_member WHERE 'ADMIN' = ANY(roles) AND active`)).map((r) => r.email)
      ).toEqual(['cat@x.com']);
    });

    it('two simultaneous demotions of the only two admins let exactly one through', async () => {
      const [first, second] = await Promise.all([
        put('/api/team/members', ADMIN, one('ana@x.com', ['REVIEWER'])),
        put('/api/team/members', ADMIN2, one('bia@x.com', ['REVIEWER'])),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      expect((await rows(`SELECT 1 FROM ${A}.team_member WHERE 'ADMIN' = ANY(roles) AND active`)).length).toBe(1);
    });
  });

  describe('PUT /api/team/limits', () => {
    const body = (extra: Record<string, unknown> = {}) => ({
      defaultDailyProductLimit: 25,
      monthlyCreditBudget: 2000,
      alertPercent: 90,
      defaultRoles: ['REVIEWER'],
      expectedVersion: 1,
      ...extra,
    });

    it('saves, bumps the version, audits and is 403 for others', async () => {
      const reply = await put('/api/team/limits', ADMIN, body({ reason: 'Q1 budget' }));
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        defaultDailyProductLimit: 25,
        monthlyCreditBudget: 2000,
        alertPercent: 90,
        defaultRoles: ['REVIEWER'],
        version: 2,
      });
      expect((await rows(`SELECT updated_by, version FROM ${A}.app_limit`))[0]).toMatchObject({
        updated_by: 'ana@x.com',
        version: 2,
      });
      const events = await rows(
        `SELECT object_kind, reason, after_value FROM ${A}.audit_event WHERE event_type = 'TEAM_LIMITS_CHANGED'`
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ object_kind: 'TEAM_LIMITS', reason: 'Q1 budget' });
      expect((await put('/api/team/limits', REVIEWER, body({ expectedVersion: 2 }))).status).toBe(403);
    });

    it('does not version or audit a no-op limits write', async () => {
      const first = await put('/api/team/limits', ADMIN, body());
      expect(first.body).toMatchObject({ version: 2 });
      const again = await put('/api/team/limits', ADMIN, body({ expectedVersion: 2, reason: 'same again' }));
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({
        defaultDailyProductLimit: 25,
        monthlyCreditBudget: 2000,
        alertPercent: 90,
        defaultRoles: ['REVIEWER'],
        version: 2,
      });
      expect((await rows(`SELECT version, updated_by FROM ${A}.app_limit`))[0]).toMatchObject({ version: 2 });
      expect(
        (await rows(`SELECT count(*)::int AS n FROM ${A}.audit_event WHERE event_type = 'TEAM_LIMITS_CHANGED'`))[0]!.n
      ).toBe(1);
      // a no-op with a stale version is still a conflict: the caller is looking at old data
      expect((await put('/api/team/limits', ADMIN, body({ expectedVersion: 1 }))).status).toBe(409);
    });

    it('answers 409 TEAM_VERSION_CONFLICT on a stale version', async () => {
      await put('/api/team/limits', ADMIN, body());
      const stale = await put('/api/team/limits', ADMIN, body());
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'TEAM_VERSION_CONFLICT' });
    });

    it.each([
      ['alertPercent 0', { alertPercent: 0 }],
      ['alertPercent 101', { alertPercent: 101 }],
      ['a negative daily limit', { defaultDailyProductLimit: -1 }],
      ['a negative budget', { monthlyCreditBudget: -5 }],
      ['a fractional budget', { monthlyCreditBudget: 10.5 }],
      ['a budget above INT', { monthlyCreditBudget: 3_000_000_000 }],
      ['an unknown default role', { defaultRoles: ['ROOT'] }],
      ['a missing version', { expectedVersion: undefined }],
      ['an extra field', { id: 2 }],
    ])('refuses %s with 400 INVALID_TEAM', async (_name, extra) => {
      const reply = await put('/api/team/limits', ADMIN, body(extra));
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_TEAM' });
      expect((await rows(`SELECT version FROM ${A}.app_limit`))[0]!.version).toBe(1);
    });

    it('accepts null for "unlimited" and "no budget"', async () => {
      const reply = await put(
        '/api/team/limits',
        ADMIN,
        body({ defaultDailyProductLimit: null, monthlyCreditBudget: null })
      );
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ defaultDailyProductLimit: null, monthlyCreditBudget: null });
    });
  });

  describe('GET /api/team/budget and the budget in /api/me', () => {
    async function workItems() {
      await pool.query(
        `CREATE TABLE ${A}.work_item (
           id BIGSERIAL PRIMARY KEY, request_id BIGINT NOT NULL, ean TEXT NOT NULL, state TEXT NOT NULL,
           reserved_credits INT NOT NULL DEFAULT 0, credits_actual NUMERIC(8,2),
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ)`
      );
    }

    it('is 403 for non-admins and reports no usage while the queue tables do not exist', async () => {
      expect((await get('/api/team/budget', REVIEWER)).status).toBe(403);
      const reply = await get('/api/team/budget', ADMIN);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        month: '2026-12',
        monthly: null,
        used: 0,
        reserved: 0,
        alertPercent: 80,
        alert: false,
        medianCredits: 8,
      });
    });

    it('sums finished credits of the month plus open reservations and raises the alert at alert_percent', async () => {
      await workItems();
      await put('/api/team/limits', ADMIN, {
        defaultDailyProductLimit: null,
        monthlyCreditBudget: 20,
        alertPercent: 80,
        defaultRoles: ['REVIEWER'],
        expectedVersion: 1,
      });
      await pool.query(
        `INSERT INTO ${A}.work_item (request_id, ean, state, reserved_credits, credits_actual, created_at, finished_at) VALUES
           (1, '1', 'SUCCEEDED', 8, 4.5, '2026-12-02T10:00:00Z', '2026-12-02T10:05:00Z'),
           (1, '2', 'FAILED',    8, 3,   '2026-12-03T10:00:00Z', '2026-12-03T10:05:00Z'),
           (1, '3', 'SUCCEEDED', 8, 9,   '2026-11-30T10:00:00Z', '2026-11-30T10:05:00Z'),
           (1, '4', 'RUNNING',   8, NULL,'2026-12-10T10:00:00Z', NULL),
           (1, '5', 'CANCELLED', 8, NULL,'2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z')`
      );
      const reply = await get('/api/team/budget', ADMIN);
      // 4.5 + 3 finished in December + 8 reserved for the open item = 15.5 -> 16 of 20 = 80 %
      expect(reply.body).toMatchObject({
        monthly: 20,
        used: 16,
        reserved: 8,
        alert: true,
        alertPercent: 80,
        month: '2026-12',
      });
      const me = await get('/api/me', REVIEWER);
      expect(me.body).toMatchObject({ budget: { monthly: 20, used: 16, alertPercent: 80, alert: true } });
    });

    it('takes the median of the last finished items as the reservation estimate, 8 when there is no history', async () => {
      await workItems();
      expect(((await get('/api/team/budget', ADMIN)).body as { medianCredits: number }).medianCredits).toBe(8);
      await pool.query(
        `INSERT INTO ${A}.work_item (request_id, ean, state, credits_actual, finished_at)
         VALUES (1,'1','SUCCEEDED',5,now()),(1,'2','SUCCEEDED',6,now()),(1,'3','SUCCEEDED',10,now())`
      );
      expect(((await get('/api/team/budget', ADMIN)).body as { medianCredits: number }).medianCredits).toBe(6);
    });

    it('writes one BUDGET_ALERT event per month, however often it is read', async () => {
      await workItems();
      await put('/api/team/limits', ADMIN, {
        defaultDailyProductLimit: null,
        monthlyCreditBudget: 10,
        alertPercent: 50,
        defaultRoles: ['REVIEWER'],
        expectedVersion: 1,
      });
      await pool.query(
        `INSERT INTO ${A}.work_item (request_id, ean, state, credits_actual, finished_at) VALUES (1,'1','SUCCEEDED',6,'2026-12-05T10:00:00Z')`
      );
      for (let i = 0; i < 3; i += 1) await get('/api/team/budget', ADMIN);
      await get('/api/me', REVIEWER);
      const events = await rows(`SELECT actor_type, object_id FROM ${A}.audit_event WHERE event_type = 'BUDGET_ALERT'`);
      expect(events).toEqual([{ actor_type: 'SYSTEM', object_id: '2026-12' }]);
      clock = new Date('2027-01-03T12:00:00Z').getTime();
      await pool.query(
        `INSERT INTO ${A}.work_item (request_id, ean, state, credits_actual, finished_at) VALUES (1,'9','SUCCEEDED',7,'2027-01-02T10:00:00Z')`
      );
      await get('/api/team/budget', ADMIN);
      expect(
        (await rows(`SELECT object_id FROM ${A}.audit_event WHERE event_type = 'BUDGET_ALERT' ORDER BY id`)).map(
          (r) => r.object_id
        )
      ).toEqual(['2026-12', '2027-01']);
    });
  });
});
