import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { routeSteps, type RegistryContext } from '../routes/registry';
import { PUBLIC_ROUTES } from './allow-list';
import { CAPABILITIES, ROLES, capabilitiesFor, type Role } from './capabilities';
import { createAuthz } from './index';
import { recordingAppkit, runChain, type RecordedRoute } from './test-harness';

/**
 * The route table (design 4.2, QA-4): every route the server registers, taken from the registry itself so a task that
 * adds a step is covered without touching this file, and from a scan of the sources so a route registered outside
 * the registry cannot hide.
 */

const empty = async () => ({ rows: [] as Record<string, unknown>[] });
// the workspace switch of guarded batch approval is read before its capability: it is on here, so this matrix is about
// capabilities (the switch has its own tests in server/batch)
const settings = async (text: string) => ({
  rows: /app_settings/.test(text) ? [{ overrides: { batch_enabled: true } }] : ([] as Record<string, unknown>[]),
});
const fakeClient = { query: empty, release: () => undefined };
const lakebase = { query: settings, pool: { query: empty, connect: async () => fakeClient } };

async function recordAll(): Promise<RecordedRoute[]> {
  const found: RecordedRoute[] = [];
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development'; // the route files then skip their own DDL: no database is needed to register
  try {
    for (const step of routeSteps) {
      const { appkit, routes } = recordingAppkit(lakebase);
      await step.run({ appkit, manualEvidenceRoot: undefined } as unknown as RegistryContext);
      found.push(...routes);
    }
  } finally {
    process.env.NODE_ENV = previous;
  }
  return found;
}

const key = (route: Pick<RecordedRoute, 'method' | 'path'>) => `${route.method.toUpperCase()} ${route.path}`;
const capabilityOf = (route: RecordedRoute) => route.handlers.find((handler) => handler.capability)?.capability;

/** The capability each route needs: the explicit mapping the matrix below pins. */
const EXPECTED: Record<string, string> = {
  'PUT /api/products/:ean/review': 'review.decide',
  'POST /api/products/:ean/attribute-overrides': 'review.act',
  'DELETE /api/products/:ean/attribute-overrides/:attributeCode': 'review.act',
  'POST /api/products/:ean/attributes/:attributeCode/evidence-files': 'review.act',
  'POST /api/products/:ean/attributes/:attributeCode/evidence': 'review.act',
  'DELETE /api/products/:ean/attributes/:attributeCode/evidence/:evidenceId': 'review.act',
  'PUT /api/products/:ean/attributes/:attributeCode/check': 'review.act',
  'PUT /api/criticality/:subcategoryId/:attributeId': 'rules.edit',
  'PUT /api/settings': 'rules.edit',
  'PUT /api/settings/:scope/:scopeId': 'rules.edit',
  'DELETE /api/settings/:scope/:scopeId': 'rules.edit',
  'PUT /api/category-templates/:id': 'rules.edit',
  'PUT /api/attribute-requirements/:subcategoryId/:attributeId': 'rules.edit',
  'PUT /api/agent-instructions': 'rules.edit',
  'POST /api/agent-instructions/:version/restore': 'rules.edit',
  'POST /api/enrichment/requests': 'enrich.request',
  'PUT /api/team/members': 'team.manage',
  'PUT /api/team/limits': 'budget.manage',
  // GET routes that expose people or money
  'GET /api/team/members': 'team.manage',
  'GET /api/team/budget': 'budget.manage',
  // the people of the workspace by e-mail and roles, for everybody who may read the catalog
  'GET /api/team/roster': 'catalog.read',
  'GET /api/audit/export': 'audit.export',
  'GET /api/rules/:categoryId': 'catalog.read',
  // BE-5: the catalog list API
  'GET /api/catalog/products': 'catalog.read',
  'GET /api/catalog/overview': 'catalog.read',
  'POST /api/catalog/select-all': 'catalog.read',
  // IMG-5: the image API
  'GET /api/products/:ean/images': 'catalog.read',
  'PUT /api/products/:ean/images/set': 'review.act',
  'POST /api/products/:ean/images/:id/reject': 'review.act',
  'POST /api/products/:ean/images/:id/restore': 'review.act',
  'PUT /api/products/:ean/images/:id/rights': 'review.act',
  'POST /api/products/:ean/images/uploads': 'review.act',
  'GET /api/products/:ean/images/:id/file/:variant': 'catalog.read',
  // BE-7: the enrichment plan, the queue and the runs
  'POST /api/enrichment/plan': 'enrich.request',
  'GET /api/enrichment/requests': 'runs.read',
  'GET /api/runs': 'runs.read',
  'GET /api/runs/:id': 'runs.read',
  'POST /api/runs/:id/cancel': 'enrich.request',
  'POST /api/runs/retry': 'enrich.request',
  // BE-11: guarded batch approval (every route, reads included, sits behind review.batch)
  'GET /api/review/batch/eligibility': 'review.batch',
  'POST /api/review/batch': 'review.batch',
  'GET /api/review/batch/:id': 'review.batch',
  'PUT /api/review/batch/:id/sample/:ean': 'review.batch',
  'POST /api/review/batch/:id/release': 'review.batch',
  'POST /api/review/batch/:id/cancel': 'review.batch',
};

describe('route table', () => {
  it('registers routes from every step of the registry', async () => {
    const routes = await recordAll();
    expect(routes.length).toBeGreaterThan(25);
    expect(routes.map(key)).toEqual(
      expect.arrayContaining(['GET /api/me', 'PUT /api/team/members', 'PUT /api/settings'])
    );
  });

  it('gives every non-GET route a capability, or lists it in the public allow-list with a reason', async () => {
    const routes = await recordAll();
    const writes = routes.filter((route) => route.method !== 'get');
    const unprotected = writes.filter(
      (route) => !capabilityOf(route) && !PUBLIC_ROUTES.some((p) => p.route === key(route))
    );
    expect(unprotected.map(key)).toEqual([]);
    for (const route of writes) {
      const capability = capabilityOf(route);
      if (capability) expect(CAPABILITIES as readonly string[], key(route)).toContain(capability);
    }
  });

  it('runs the capability guard before the handler, never as the last handler', async () => {
    for (const route of (await recordAll()).filter((r) => capabilityOf(r))) {
      const index = route.handlers.findIndex((handler) => handler.capability);
      expect(index, key(route)).toBe(0);
      expect(route.handlers.length, key(route)).toBeGreaterThan(1);
    }
  });

  it('has no stale allow-list entry, and every entry says why', async () => {
    const keys = new Set((await recordAll()).map(key));
    for (const entry of PUBLIC_ROUTES) {
      expect(keys.has(entry.route) || entry.external === true, entry.route).toBe(true);
      expect(entry.reason.length, entry.route).toBeGreaterThan(20);
    }
  });

  it('pins the capability of every protected route', async () => {
    const routes = await recordAll();
    const actual = Object.fromEntries(routes.filter((r) => capabilityOf(r)).map((r) => [key(r), capabilityOf(r)]));
    expect(actual).toEqual(EXPECTED);
  });

  it('knows every route written in the sources (a route outside the registry fails here)', async () => {
    const recorded = new Set((await recordAll()).map(key));
    const scanned: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !/test-harness/.test(name)) {
          const source = readFileSync(path, 'utf8');
          for (const match of source.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g)) {
            scanned.push(`${match[1]!.toUpperCase()} ${match[2]}`);
          }
        }
      }
    };
    walk(join(__dirname, '..'));
    const outside = scanned.filter((route) => !recorded.has(route) && !route.startsWith('GET /assets/'));
    expect(outside).toEqual([]);
    expect(scanned.length).toBeGreaterThan(20);
  });
});

describe('role x route matrix (403 / pass)', () => {
  const guardFor = async (route: RecordedRoute, roles: Role[], options: { active?: boolean } = {}) => {
    const authz = {
      access: async (email: string) => ({
        email,
        roles: options.active === false ? [] : roles,
        capabilities: options.active === false ? [] : capabilitiesFor(roles),
        member: true,
        active: options.active !== false,
      }),
    };
    // the route's own guard is bound to the installed service: install this test's one for the call
    const { installAuthz } = await import('./index');
    installAuthz(authz as never);
    return runChain(
      route.handlers,
      { headers: { 'x-forwarded-email': 'p@x.com', 'x-forwarded-user': '1' } },
      { upTo: 1 }
    );
  };

  const SUBJECTS: [string, Role[]][] = [
    ['REVIEWER', ['REVIEWER']],
    ['REQUESTER', ['REQUESTER']],
    ['RULES_EDITOR', ['RULES_EDITOR']],
    ['ADMIN', ['ADMIN']],
    ['REVIEWER+REQUESTER (the default roles)', ['REVIEWER', 'REQUESTER']],
    ['nobody (closed team)', []],
  ];

  for (const [label, roles] of SUBJECTS) {
    it(`${label}: passes exactly the routes whose capability it holds, 403 on the rest`, async () => {
      // the batch switch is on in this matrix (see `settings` above), so a reviewer holds review.batch here
      const held = new Set(capabilitiesFor(roles, { batchEnabled: true }));
      for (const route of (await recordAll()).filter((r) => capabilityOf(r))) {
        const reply = await guardFor(route, roles);
        const allowed = held.has(capabilityOf(route) as never);
        expect(reply.status, `${label} ${key(route)}`).toBe(allowed ? 200 : 403);
        expect(reply.passed, `${label} ${key(route)}`).toBe(allowed);
      }
    });
  }

  it('nobody signed in (no identity headers): 401 UNIDENTIFIED_USER on every protected route, the handler never runs', async () => {
    const protectedRoutes = (await recordAll()).filter((r) => capabilityOf(r));
    // the routes of BE-7 are in the matrix, so a new one cannot skip this
    for (const name of Object.keys(EXPECTED).filter((n) => /\/api\/(enrichment|runs)/.test(n))) {
      expect(protectedRoutes.map(key), name).toContain(name);
    }
    for (const route of protectedRoutes) {
      const reply = await runChain(route.handlers, { headers: {} }, { upTo: 1 });
      expect(reply.status, key(route)).toBe(401);
      expect(reply.body, key(route)).toMatchObject({ code: 'UNIDENTIFIED_USER' });
      expect(reply.passed, key(route)).toBe(false);
    }
  });

  it('a deactivated ADMIN passes nothing', async () => {
    for (const route of (await recordAll()).filter((r) => capabilityOf(r))) {
      expect((await guardFor(route, ['ADMIN'], { active: false })).status, key(route)).toBe(403);
    }
  });

  it('pins who may do what on the routes of the screens', async () => {
    const routes = new Map((await recordAll()).map((route) => [key(route), route]));
    const allowed = async (name: string, roles: Role[]) => (await guardFor(routes.get(name)!, roles)).passed;
    expect(await allowed('POST /api/enrichment/requests', ['REQUESTER'])).toBe(true);
    expect(await allowed('POST /api/enrichment/requests', ['REVIEWER'])).toBe(false);
    expect(await allowed('PUT /api/products/:ean/review', ['REVIEWER'])).toBe(true);
    expect(await allowed('PUT /api/products/:ean/review', ['REQUESTER'])).toBe(false);
    expect(await allowed('PUT /api/settings', ['RULES_EDITOR'])).toBe(true);
    expect(await allowed('PUT /api/settings', ['REVIEWER'])).toBe(false);
    expect(await allowed('PUT /api/team/members', ['RULES_EDITOR'])).toBe(false);
    expect(await allowed('GET /api/audit/export', ['ADMIN'])).toBe(true);
    expect(await allowed('GET /api/audit/export', ['REVIEWER'])).toBe(false);
    expect([...ROLES]).toHaveLength(4);
    expect(createAuthz).toBeTypeOf('function');
  });
});
