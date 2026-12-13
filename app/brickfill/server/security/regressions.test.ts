import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CAPABILITIES, capabilitiesFor, installAuthz, type Role } from '../authz';
import { recordingAppkit, runChain, type RecordedRoute } from '../authz/test-harness';
import { csvCell, csvLine, jsonlLine } from '../audit/export';
import { devLimiterKey } from '../dev/dev-users';
import { createEvidenceReadPolicy } from '../evidence-policy';
import { Readable } from 'node:stream';
import { imageFileHeaders, resolveVariant, type VariantRow } from '../images/files';
import { detectImage, MAX_SCREENSHOT_BYTES } from '../manual-evidence';
import { readBody } from '../routes/review-common';
import { routeSteps, type RegistryContext } from '../routes/registry';
import { buildCsp } from './headers';
import { installSecurity } from './index';
import { classify, LIMITS, overrideLimiterKey } from './rate-limit';

/**
 * QA-3 security regressions at server level. Every test names the control it protects (SEC-1 headers/CSP, origin check,
 * rate limit, evidence policy; BE-4 roles; BE-8 export; IMG-5 image file route) and fails if that control is removed.
 * Offline: a real Express app on a loopback port, or the route table's handler chains, never a database or a network.
 */

const empty = async () => ({ rows: [] as Record<string, unknown>[] });
const fakeClient = { query: empty, release: () => undefined };
/**
 * The workspace switch of guarded batch approval (`batch_enabled` of the global settings row). The batch guard reads it
 * again on every request, so a test flips it here; on by default, so the role matrix is about roles.
 */
const workspace = { batchEnabled: true };
const settings = async (text: string) => ({
  rows: /app_settings/.test(text)
    ? [{ overrides: { batch_enabled: workspace.batchEnabled } }]
    : ([] as Record<string, unknown>[]),
});
const lakebase = { query: settings, pool: { query: empty, connect: async () => fakeClient } };

const table: RecordedRoute[] = [];
beforeAll(async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development'; // the route files then skip their own DDL: no database is needed to register
  try {
    for (const step of routeSteps) {
      const { appkit, routes } = recordingAppkit(lakebase);
      await step.run({ appkit, manualEvidenceRoot: undefined } as unknown as RegistryContext);
      table.push(...routes);
    }
  } finally {
    process.env.NODE_ENV = previous;
  }
});

const key = (route: Pick<RecordedRoute, 'method' | 'path'>) => `${route.method.toUpperCase()} ${route.path}`;
const capabilityOf = (route: RecordedRoute) => route.handlers.find((handler) => handler.capability)?.capability;
const concrete = (path: string) => path.replace(/:\w+/g, 'x1');

// --- a real Express app wearing the security layers --------------------------------------------------------------

let server: Server | undefined;
let scratch: string | undefined;
afterEach(() => {
  workspace.batchEnabled = true;
  server?.close();
  server = undefined;
  overrideLimiterKey(undefined);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

async function listen(app: express.Express) {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server?.once('listening', resolve));
  return `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
}

const PRODUCTION = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;

/** An app with every WRITE route of the real route table replaced by a handler that answers 200. */
async function appWithTheRouteTable(env: NodeJS.ProcessEnv) {
  const app = express();
  installSecurity(app, env);
  for (const route of table) {
    (app as unknown as Record<string, (path: string, handler: express.RequestHandler) => void>)[route.method](
      route.path,
      (_req, res) => void res.status(200).json({ reached: true })
    );
  }
  return listen(app);
}

describe('origin check (SEC-1 F9): a write from another site is refused before any route runs', () => {
  const FOREIGN = [
    'https://evil.example',
    'http://evil.example',
    'null',
    'https://evil.example:8443',
    'https://127.0.0.1.evil.example',
    'https://localhost',
    'https://localhost:8000',
  ];

  it('refuses a foreign Origin with 403 CROSS_ORIGIN_FORBIDDEN on every write route of the table', async () => {
    const base = await appWithTheRouteTable(PRODUCTION);
    const writes = table.filter((route) => route.method !== 'get');
    expect(writes.length).toBeGreaterThan(20);
    let person = 0;
    for (const route of writes) {
      for (const origin of FOREIGN) {
        const response = await fetch(base + concrete(route.path), {
          method: route.method.toUpperCase(),
          // a person of their own per request: this test is about the origin, not about the write limit
          headers: { Origin: origin, 'X-BrickFill-Upload': '1', 'x-forwarded-email': `u${++person}@example.com` },
        });
        expect(response.status, `${key(route)} from ${origin}`).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'CROSS_ORIGIN_FORBIDDEN' });
      }
    }
  });

  it('refuses Sec-Fetch-Site: cross-site on every write route even when the Origin looks right', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    let person = 0;
    for (const route of table.filter((r) => r.method !== 'get')) {
      const response = await fetch(base + concrete(route.path), {
        method: route.method.toUpperCase(),
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: base,
          'X-BrickFill-Upload': '1',
          'x-forwarded-email': `s${++person}@example.com`,
        },
      });
      expect(response.status, key(route)).toBe(403);
    }
  });

  it('still lets a same-origin browser write through (the check is not a blanket refusal)', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const route = table.find((r) => key(r) === 'PUT /api/settings')!;
    const response = await fetch(base + route.path, {
      method: 'PUT',
      headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(response.status).toBe(200);
  });

  it('refuses an Origin that is neither the Host nor the forwarded host of the request', async () => {
    const base = await appWithTheRouteTable(PRODUCTION);
    const response = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { Origin: 'https://evil.example' },
    });
    expect(response.status).toBe(403);
  });

  it('requires the X-BrickFill-Upload header on the evidence upload route (an HTML form cannot send it)', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const url = `${base}/api/products/7900000001065/attributes/color/evidence-files`;
    const refused = await fetch(url, { method: 'POST', headers: { Origin: base } });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'UPLOAD_HEADER_REQUIRED' });
    expect((await fetch(url, { method: 'POST', headers: { Origin: base, 'X-BrickFill-Upload': '1' } })).status).toBe(
      200
    );
  });
});

describe('rate limit (SEC-1 F6): a burst is answered 429 with Retry-After, per user', () => {
  const burst = async (base: string, path: string, method: string, headers: Record<string, string>, times: number) => {
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < times; i += 1) {
      last = await fetch(base + path, { method, headers });
      statuses.push(last.status);
    }
    return { statuses, last: last! };
  };

  it('answers 429 RATE_LIMITED with a positive Retry-After once the write limit is spent', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const headers = { Origin: base, 'x-forwarded-email': 'burst@example.com' };
    const { statuses, last } = await burst(base, '/api/settings', 'PUT', headers, LIMITS.write + 5);
    expect(statuses.slice(0, LIMITS.write).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(LIMITS.write)).toEqual([429, 429, 429, 429, 429]);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await last.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect(last.headers.get('x-content-type-options')).toBe('nosniff'); // the refusal itself wears the headers
  });

  it('limits reads, enrichment requests and uploads in their own classes', () => {
    expect(classify('GET', '/api/catalog/products')).toBe('read');
    expect(classify('POST', '/api/enrichment/requests')).toBe('enrich');
    expect(classify('POST', '/api/products/7900000001065/attributes/color/evidence-files')).toBe('upload');
    expect(classify('PUT', '/api/settings')).toBe('write');
    expect(classify('DELETE', '/api/products/1/attribute-overrides/color')).toBe('write');
    expect(classify('GET', '/health')).toBeUndefined();
    expect(LIMITS).toEqual({ read: 300, write: 60, enrich: 10, upload: 20 });
  });

  it('stops an enrichment burst at 10 a minute', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const { statuses } = await burst(
      base,
      '/api/enrichment/requests',
      'POST',
      { Origin: base, 'x-forwarded-email': 'enrich@example.com' },
      LIMITS.enrich + 2
    );
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);
  });

  it('does not let a burst by one user slow another user (the proxy e-mail is the key)', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const a = { Origin: base, 'x-forwarded-email': 'a@example.com' };
    const { statuses } = await burst(base, '/api/settings', 'PUT', a, LIMITS.write + 1);
    expect(statuses[statuses.length - 1]).toBe(429);
    const other = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { Origin: base, 'x-forwarded-email': 'b@example.com' },
    });
    expect(other.status).toBe(200);
  });

  it('in development the key is the X-Dev-User fixture user, so one user burst leaves the others alone', async () => {
    overrideLimiterKey(devLimiterKey);
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const { statuses } = await burst(
      base,
      '/api/settings',
      'PUT',
      { Origin: base, 'x-dev-user': 'reviewer' },
      LIMITS.write + 1
    );
    expect(statuses[statuses.length - 1]).toBe(429);
    for (const user of ['admin', 'requester']) {
      const response = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { Origin: base, 'x-dev-user': user },
      });
      expect(response.status, user).toBe(200);
    }
  });

  it('cannot be dodged by choosing another identity header the proxy does not set', async () => {
    const base = await appWithTheRouteTable({ NODE_ENV: 'development' });
    const statuses: number[] = [];
    for (let i = 0; i < LIMITS.write + 3; i += 1) {
      const response = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        // X-Dev-User is a development switch only (not installed here): it must not give a fresh bucket per value
        headers: { Origin: base, 'x-dev-user': `user-${i}`, 'x-forwarded-for': `10.0.0.${i}` },
      });
      statuses.push(response.status);
    }
    expect(statuses[statuses.length - 1]).toBe(429);
  });
});

describe('security headers (SEC-1 F5): present on every route class', () => {
  async function appWithEveryClass() {
    scratch = mkdtempSync(join(tmpdir(), 'bf-sec-'));
    writeFileSync(join(scratch, 'app.js'), 'console.log(1)');
    const app = express();
    // registered BEFORE the security step, like AppKit's own plugin routes and its static server
    app.use('/assets', express.static(scratch));
    app.get('/api/files/evidence/raw', (_req, res) => void res.send('file'));
    installSecurity(app, PRODUCTION);
    app.get('/health', (_req, res) => void res.json({ ok: true }));
    app.get('/api/ping', (_req, res) => void res.json({ ok: true }));
    app.put('/api/ping', (_req, res) => void res.json({ ok: true }));
    app.get('/', (_req, res) => void res.type('html').send('<html></html>'));
    app.get('/boom', () => {
      throw new Error('boom');
    });
    return listen(app);
  }

  const CLASSES: [string, string, RequestInit?, number?][] = [
    ['page', '/'],
    ['static asset', '/assets/app.js'],
    ['AppKit plugin route', '/api/files/evidence/raw'],
    ['health', '/health'],
    ['API read', '/api/ping'],
    [
      'API write refused by the origin check',
      '/api/ping',
      { method: 'PUT', headers: { Origin: 'https://evil.example' } },
    ],
    ['404 page', '/does-not-exist'],
    ['500 page', '/boom'],
  ];

  it.each(CLASSES)('%s answers with the full header set', async (_name, path, init) => {
    const base = await appWithEveryClass();
    const response = await fetch(base + path, init);
    const header = (name: string) => response.headers.get(name);
    expect(header('x-content-type-options'), path).toBe('nosniff');
    expect(header('x-frame-options'), path).toBe('DENY');
    expect(header('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
    expect(header('permissions-policy'), path).toContain('camera=()');
    expect(header('content-security-policy'), path).toContain('default-src');
  });

  it.each(CLASSES.filter(([, path]) => !['/does-not-exist', '/boom'].includes(path)))(
    '%s carries the app policy: self only, no inline or eval scripts, no framing',
    async (_name, path, init) => {
      const base = await appWithEveryClass();
      const csp = (await fetch(base + path, init)).headers.get('content-security-policy')!;
      expect(csp).toBe(buildCsp(PRODUCTION));
      const script = csp.split('; ').find((directive) => directive.startsWith('script-src'))!;
      expect(script).not.toContain("'unsafe-inline'");
      expect(script).not.toContain("'unsafe-eval'");
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
    }
  );

  it('enforces by default and falls back to enforcing on a mistyped CSP_MODE (a typo cannot switch the policy off)', async () => {
    for (const mode of [undefined, '', 'off', 'none', 'reportonly', 'ENFORCE']) {
      const app = express();
      installSecurity(app, { NODE_ENV: 'production', ...(mode === undefined ? {} : { CSP_MODE: mode }) });
      app.get('/', (_req, res) => void res.send('x'));
      const base = await listen(app);
      const response = await fetch(base);
      expect(response.headers.get('content-security-policy'), String(mode)).toContain("default-src 'self'");
      expect(response.headers.get('content-security-policy-report-only'), String(mode)).toBeNull();
      server?.close();
    }
  });

  it('does not open the policy in production with the development extensions', () => {
    const csp = buildCsp(PRODUCTION, [{ scriptSrc: ["'unsafe-eval'"], connectSrc: ['ws://localhost:*'] }]);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toContain('ws://');
  });

  it('puts the layers ahead of routes registered before them (a plugin route cannot skip the origin check)', async () => {
    const app = express();
    app.put('/api/early', (_req, res) => void res.json({ reached: true }));
    installSecurity(app, PRODUCTION);
    const base = await listen(app);
    expect(
      (await fetch(`${base}/api/early`, { method: 'PUT', headers: { Origin: 'https://evil.example' } })).status
    ).toBe(403);
  });
});

// --- the role service, as the routes see it -----------------------------------------------------------------------

const SIGNED_IN = { headers: { 'x-forwarded-email': 'p@x.com', 'x-forwarded-user': '1' } };

/** What each role holds with the batch switch off: written out, never read from capabilitiesFor. */
const ROLE_CAPABILITIES: Record<string, string[]> = {
  REVIEWER: ['catalog.read', 'audit.read', 'runs.read', 'review.act', 'review.decide'],
  REQUESTER: ['catalog.read', 'audit.read', 'runs.read', 'enrich.request'],
  RULES_EDITOR: ['catalog.read', 'audit.read', 'runs.read', 'rules.edit'],
  ADMIN: [...CAPABILITIES],
};

/**
 * Installs a role service for one person with one role. `access` (the cached read most guards use) and `accessNow`
 * (the fresh read the batch guard uses) answer the same person, roles and capabilities, as the real service does once
 * its cache is current; `freshRoles` makes the fresh read differ, to show which one a guard trusts.
 */
function installRole(role: string, options: { active?: boolean; freshRoles?: string[] } = {}) {
  const answer = (roles: string[]) => async (email: string) => ({
    email,
    roles,
    capabilities: roles.flatMap((r) => [
      ...ROLE_CAPABILITIES[r]!,
      ...(r === 'REVIEWER' && workspace.batchEnabled ? ['review.batch'] : []),
    ]),
    member: true,
    active: options.active !== false,
  });
  installAuthz({
    access: answer([role]),
    accessNow: answer(options.freshRoles ?? [role]),
    batchEnabled: () => workspace.batchEnabled,
    batchEnabledNow: async () => workspace.batchEnabled,
  } as never);
}

// --- identity and roles (BE-4) ------------------------------------------------------------------------------------

/** Reads that answer without naming the caller: pinned, so a new one has to be added here on purpose (see the report). */
const OPEN_READS = new Set([
  'GET /api/config',
  'GET /api/products/:ean/review-state',
  'GET /api/products/:ean/review',
  'GET /api/products/:ean/published-diff',
  'GET /api/review/queue/summary',
  'GET /api/settings',
  'GET /api/category-templates',
  'GET /api/attribute-requirements/:subcategoryId',
  'GET /api/agent-instructions',
  'GET /api/lakebase-query/:key',
  'GET /api/criticality/:subcategoryId',
]);

describe('identity (BE-4 F10): no signed-in user, no write', () => {
  const NO_ONE = { headers: {} as Record<string, string>, params: { ean: '7900000001065', id: 'x', key: 'k' } };

  it('answers 401 UNIDENTIFIED_USER on every write route of the table, and the handler never runs', async () => {
    const writes = table.filter((route) => route.method !== 'get');
    expect(writes.length).toBeGreaterThan(20);
    for (const route of writes) {
      const reply = await runChain(route.handlers, NO_ONE);
      expect(reply.status, key(route)).toBe(401);
      expect(reply.body, key(route)).toMatchObject({ code: 'UNIDENTIFIED_USER' });
      expect(reply.passed, key(route)).toBe(false);
    }
  });

  it('answers 401 on every guarded read, and on /api/me and /api/audit', async () => {
    const reads = table.filter((route) => route.method === 'get');
    for (const route of reads.filter((r) => capabilityOf(r) || ['GET /api/me', 'GET /api/audit'].includes(key(r)))) {
      const reply = await runChain(route.handlers, NO_ONE);
      expect(reply.status, key(route)).toBe(401);
    }
  });

  it('knows exactly which reads answer without an identity (only the Apps proxy stands in front of them)', () => {
    const unguarded = table
      .filter((route) => route.method === 'get' && !capabilityOf(route))
      .map(key)
      .filter((name) => !['GET /api/me', 'GET /api/audit'].includes(name));
    expect(new Set(unguarded)).toEqual(OPEN_READS);
  });

  it('treats a syntactically bad forwarded e-mail as no identity', async () => {
    for (const email of ['not-an-email', 'a@b@c', 'a b@x.com', 'x@y.com,z@w.com', 'a@x.com\r\nX: y', '']) {
      const route = table.find((r) => key(r) === 'PUT /api/settings')!;
      const reply = await runChain(route.handlers, {
        headers: { 'x-forwarded-email': email, 'x-forwarded-user': '1' },
      });
      expect(reply.status, JSON.stringify(email)).toBe(401);
    }
  });
});

describe('roles (BE-4 F1): the capability matrix over every registered route', () => {
  // the intended matrix, written out here on purpose: it does not read capabilitiesFor, so editing the role table
  // alone cannot change what this test expects
  const MATRIX = ROLE_CAPABILITIES;
  /** What a role holds while the workspace switch of guarded batch approval is on (design 4.8). */
  const held = (role: string) => [...MATRIX[role]!, ...(role === 'REVIEWER' ? ['review.batch'] : [])];

  const guard = async (route: RecordedRoute, role: string) => {
    installRole(role);
    return runChain(route.handlers, SIGNED_IN, { upTo: 1 });
  };

  it('keeps the role table as designed (REVIEWER, REQUESTER, RULES_EDITOR, ADMIN)', () => {
    for (const [role, expected] of Object.entries(MATRIX)) {
      expect(capabilitiesFor([role]), role).toEqual(CAPABILITIES.filter((c) => expected.includes(c)));
    }
    expect(capabilitiesFor([])).toEqual([]);
    expect(capabilitiesFor(['reviewer', 'admin', 'ROOT', '__proto__'])).toEqual([]); // anything but the exact roles is nobody
  });

  for (const role of Object.keys(MATRIX)) {
    it(`${role}: every guarded route is 403 unless the role holds its capability`, async () => {
      for (const route of table.filter((r) => capabilityOf(r))) {
        const allowed = held(role).includes(capabilityOf(route)!);
        const reply = await guard(route, role);
        expect(reply.status, `${role} ${key(route)}`).toBe(allowed ? 200 : 403);
        expect(reply.passed, `${role} ${key(route)}`).toBe(allowed);
      }
    });
  }

  it('REQUESTER cannot approve, edit evidence, change rules or manage the team; REVIEWER cannot start spend', async () => {
    const find = (name: string) => table.find((r) => key(r) === name)!;
    const refused = async (name: string, role: string) => (await guard(find(name), role)).status === 403;
    for (const name of [
      'PUT /api/products/:ean/review',
      'POST /api/products/:ean/attribute-overrides',
      'POST /api/products/:ean/attributes/:attributeCode/evidence-files',
      'PUT /api/settings',
      'PUT /api/team/members',
      'PUT /api/team/limits',
      'GET /api/audit/export',
    ]) {
      expect(await refused(name, 'REQUESTER'), `REQUESTER ${name}`).toBe(true);
    }
    for (const name of ['POST /api/enrichment/requests', 'POST /api/enrichment/plan', 'POST /api/runs/retry']) {
      expect(await refused(name, 'REVIEWER'), `REVIEWER ${name}`).toBe(true);
    }
    for (const role of ['REVIEWER', 'REQUESTER', 'RULES_EDITOR']) {
      for (const name of [
        'PUT /api/team/members',
        'PUT /api/team/limits',
        'GET /api/audit/export',
        'GET /api/team/budget',
      ]) {
        expect(await refused(name, role), `${role} ${name}`).toBe(true);
      }
    }
  });

  it('answers 403 with no capability when the person is not in the closed team or was deactivated', async () => {
    for (const route of table.filter((r) => capabilityOf(r))) {
      installRole('ADMIN', { active: false });
      const reply = await runChain(route.handlers, SIGNED_IN, { upTo: 1 });
      expect(reply.status, key(route)).toBe(403);
      expect(reply.passed, key(route)).toBe(false);
    }
  });

  it('the audit export is an ADMIN-only route', () => {
    const exportRoute = table.find((r) => key(r) === 'GET /api/audit/export')!;
    expect(capabilityOf(exportRoute)).toBe('audit.export');
    expect(CAPABILITIES.filter((c) => c === 'audit.export').length).toBe(1);
    const holders = Object.entries(MATRIX)
      .filter(([, caps]) => caps.includes('audit.export'))
      .map(([role]) => role);
    expect(holders).toEqual(['ADMIN']);
    for (const role of ['REVIEWER', 'REQUESTER', 'RULES_EDITOR'])
      expect(capabilitiesFor([role])).not.toContain('audit.export');
  });
});

describe('guarded batch (BE-11): review.batch is held by few and every batch route needs it', () => {
  const BATCH = () => table.filter((route) => route.path.startsWith('/api/review/batch'));

  it('puts review.batch behind every batch route, reads included', () => {
    expect(BATCH().length).toBeGreaterThanOrEqual(6);
    for (const route of BATCH()) expect(capabilityOf(route), key(route)).toBe('review.batch');
  });

  it('gives review.batch to ADMIN, and to REVIEWER only while the workspace enables it; never to REQUESTER or RULES_EDITOR', () => {
    expect(capabilitiesFor(['REVIEWER'])).not.toContain('review.batch');
    expect(capabilitiesFor(['REVIEWER'], { batchEnabled: false })).not.toContain('review.batch');
    expect(capabilitiesFor(['REVIEWER'], { batchEnabled: true })).toContain('review.batch');
    expect(capabilitiesFor(['ADMIN'])).toContain('review.batch');
    for (const role of ['REQUESTER', 'RULES_EDITOR'] as Role[]) {
      expect(capabilitiesFor([role], { batchEnabled: true }), role).not.toContain('review.batch');
    }
  });

  const call = (route: RecordedRoute) => runChain(route.handlers, SIGNED_IN, { upTo: 1 });

  it('with the switch on, lets ADMIN and REVIEWER through every batch route, reads included', async () => {
    for (const role of ['ADMIN', 'REVIEWER']) {
      for (const route of BATCH()) {
        installRole(role);
        const reply = await call(route);
        expect(reply.status, `${role} ${key(route)}`).toBe(200);
        expect(reply.passed, `${role} ${key(route)}`).toBe(true);
      }
    }
  });

  it('refuses release, create, sample and cancel to REQUESTER and RULES_EDITOR with FORBIDDEN, switch on or not', async () => {
    for (const enabled of [true, false]) {
      workspace.batchEnabled = enabled;
      for (const role of ['REQUESTER', 'RULES_EDITOR']) {
        for (const route of BATCH()) {
          installRole(role);
          const reply = await call(route);
          expect(reply.status, `${role} ${key(route)} (switch ${enabled})`).toBe(403);
          expect(reply.passed).toBe(false);
          if (enabled) expect(reply.body, `${role} ${key(route)}`).toMatchObject({ code: 'FORBIDDEN' });
        }
      }
    }
  });

  it('with the switch off, refuses everyone identified, an ADMIN included, with BATCH_DISABLED', async () => {
    workspace.batchEnabled = false;
    for (const role of Object.keys(ROLE_CAPABILITIES)) {
      for (const route of BATCH()) {
        installRole(role);
        const reply = await call(route);
        expect(reply.status, `${role} ${key(route)}`).toBe(403);
        expect(reply.body, `${role} ${key(route)}`).toMatchObject({ code: 'BATCH_DISABLED' });
        expect(reply.passed).toBe(false);
      }
    }
  });

  it('decides from a fresh role read: an ADMIN whose role was just taken away is refused, whatever the cache says', async () => {
    for (const route of BATCH()) {
      installRole('ADMIN', { freshRoles: [] });
      const reply = await call(route);
      expect(reply.status, key(route)).toBe(403);
      expect(reply.body, key(route)).toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('answers 401 with no identity before it reads the switch or the roles', async () => {
    for (const route of BATCH()) {
      const reply = await runChain(route.handlers, { headers: {} }, { upTo: 1 });
      expect(reply.status, key(route)).toBe(401);
      expect(reply.body, key(route)).toMatchObject({ code: 'UNIDENTIFIED_USER' });
    }
  });
});

// --- evidence files (SEC-1 F8) ------------------------------------------------------------------------------------

describe('evidence file policy (SEC-1 F8): one known file at a time, never a listing', () => {
  const ROOT = '/Volumes/main/brickfill/evidence';
  const UUID_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const UUID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const policy = createEvidenceReadPolicy(ROOT, 'evidence');
  const user = { id: 'u', isServicePrincipal: false } as never;
  const check = (action: string, path: string, volume = 'evidence', who = user) =>
    policy(action as never, { volume, path } as never, who);

  it('allows a read of a file in the layout the job writes', () => {
    expect(check('read', `${ROOT}/${UUID_A}/${UUID_B}/page.png`)).toBe(true);
    expect(check('download', `${ROOT}/${UUID_A}/${UUID_B}/source.pdf`)).toBe(true);
  });

  it.each(['list', 'preview', 'upload', 'delete', 'mkdir', 'write', 'move', 'copy', 'LIST', ''])(
    'denies the %s action',
    (action) => {
      expect(check(action, `${ROOT}/${UUID_A}/${UUID_B}/page.png`)).toBe(false);
      expect(check(action, ROOT)).toBe(false);
    }
  );

  it('denies the listing of the root and of any directory', () => {
    for (const path of [ROOT, `${ROOT}/`, `${ROOT}/${UUID_A}`, `${ROOT}/${UUID_A}/`, `${ROOT}/${UUID_A}/${UUID_B}/`]) {
      expect(check('read', path), path).toBe(false);
      expect(check('list', path), path).toBe(false);
    }
  });

  it.each([
    `${ROOT}/../other/${UUID_A}/pilot.json`,
    `${ROOT}/${UUID_A}/../${UUID_A}/pilot.json`,
    `${ROOT}/${UUID_A}/${UUID_B}/../${UUID_B}/page.png`,
    `${ROOT}/./${UUID_A}/pilot.json`,
    `${ROOT}//${UUID_A}/pilot.json`,
    `${ROOT}/${UUID_A}//pilot.json`,
    `${ROOT}/${UUID_A}/%2e%2e/pilot.json`,
    `${ROOT}/${UUID_A}%2fpilot.json`,
    `${ROOT}/${UUID_A}/pilot.json\0.png`,
    `${ROOT}/${UUID_A}\\pilot.json`,
    `${ROOT}/${UUID_A}/pilot.json/`,
    `${ROOT}/${UUID_A}/pilot.json `,
    `${ROOT}/${UUID_A.toUpperCase()}/PILOT.JSON`,
    `${ROOT}x/${UUID_A}/pilot.json`,
    `${ROOT}-copy/${UUID_A}/pilot.json`,
    '/Volumes/main/brickfill/other_volume/' + UUID_A + '/pilot.json',
    `${UUID_A}/pilot.json`,
    `./${UUID_A}/pilot.json`,
    '/etc/passwd',
    '/Volumes/main/brickfill/evidence/../../../../etc/passwd',
    `${ROOT}/${UUID_A}/${UUID_B}/page.svg`,
    `${ROOT}/${UUID_A}/${UUID_B}/page.png.exe`,
    `${ROOT}/${UUID_A}/${UUID_B}/.hidden`,
    `${ROOT}/notes.txt`,
  ])('denies the non-canonical or off-layout path %j', (path) => {
    expect(check('read', path)).toBe(false);
    expect(check('download', path)).toBe(false);
  });

  it('denies another volume, a missing path and a missing root', () => {
    expect(check('read', `${ROOT}/${UUID_A}/pilot.json`, 'generic')).toBe(false);
    expect(policy('read', { volume: 'evidence' } as never, user)).toBe(false);
    expect(
      createEvidenceReadPolicy(undefined)(
        'read',
        { volume: 'evidence', path: `${ROOT}/${UUID_A}/pilot.json` } as never,
        user
      )
    ).toBe(false);
    expect(
      createEvidenceReadPolicy('relative/root')(
        'read',
        { volume: 'evidence', path: `relative/root/${UUID_A}/pilot.json` } as never,
        user
      )
    ).toBe(false);
  });

  it('keeps the images volume layout out of reach of a signed-in user (only the app itself reads it)', () => {
    const image = `${ROOT}/images/7900000001065/${'a'.repeat(32)}/original.jpg`;
    expect(check('read', image)).toBe(false);
    expect(check('read', image, 'evidence', { id: 'sp', isServicePrincipal: true } as never)).toBe(true);
  });

  it('serves the manual volume only at the layout the upload route writes', () => {
    const manual = createEvidenceReadPolicy('/Volumes/main/brickfill/manual_evidence', 'manual_evidence');
    const at = (path: string) => manual('read', { volume: 'manual_evidence', path } as never, user);
    const root = '/Volumes/main/brickfill/manual_evidence';
    expect(at(`${root}/manual/7900000001065/color/${'a'.repeat(64)}.png`)).toBe(true);
    expect(at(`${root}/manual/7900000001065/color/${'a'.repeat(64)}.png/../x.png`)).toBe(false);
    expect(at(`${root}/manual/7900000001065/../7900000001066/color/${'a'.repeat(64)}.png`)).toBe(false);
    expect(at(`${root}/images/7900000001065/${'a'.repeat(32)}/original.jpg`)).toBe(false);
    expect(manual('list', { volume: 'manual_evidence', path: root } as never, user)).toBe(false);
  });
});

// --- image file route (IMG-5 F18) ---------------------------------------------------------------------------------

describe('image file route (IMG-5 F18): the path comes from the row of THIS product and image, never from the request', () => {
  const EAN = '7900000001065';
  const OTHER_EAN = '7900000001096';
  const ID = 'a'.repeat(32);
  const OTHER_ID = 'b'.repeat(32);
  const row = (overrides: Partial<VariantRow> = {}): VariantRow => ({
    format: 'JPEG',
    sha256: 'f'.repeat(64),
    original_path: `images/${EAN}/${ID}/original.jpg`,
    normalized_path: `images/${EAN}/${ID}/normalized.jpg`,
    preview_path: `images/${EAN}/${ID}/preview.jpg`,
    thumb_path: `images/${EAN}/${ID}/thumb.jpg`,
    ...overrides,
  });
  const bind = { ean: EAN, imageId: ID };

  it('serves the four variants of its own image', () => {
    for (const variant of ['thumb', 'preview', 'normalized', 'original']) {
      expect(resolveVariant(row(), variant, bind), variant).toMatchObject({ contentType: 'image/jpeg' });
    }
  });

  it("refuses a row whose path names another product's file", () => {
    expect(resolveVariant(row({ thumb_path: `images/${OTHER_EAN}/${ID}/thumb.jpg` }), 'thumb', bind)).toBeNull();
    expect(
      resolveVariant(row({ original_path: `manual/${OTHER_EAN}/images/${ID}${'0'.repeat(32)}.jpg` }), 'original', bind)
    ).toBeNull();
  });

  it('refuses a row whose path names another image of the same product', () => {
    expect(resolveVariant(row({ preview_path: `images/${EAN}/${OTHER_ID}/preview.jpg` }), 'preview', bind)).toBeNull();
  });

  it('refuses a request for the id or the ean of another product', () => {
    expect(resolveVariant(row(), 'thumb', { ean: OTHER_EAN, imageId: ID })).toBeNull();
    expect(resolveVariant(row(), 'thumb', { ean: EAN, imageId: OTHER_ID })).toBeNull();
    expect(resolveVariant(row(), 'thumb', { ean: '../etc', imageId: ID })).toBeNull();
    expect(resolveVariant(row(), 'thumb', { ean: EAN, imageId: '../../x' })).toBeNull();
  });

  it.each([
    `images/${EAN}/${ID}/../${ID}/thumb.jpg`,
    `images/${EAN}/${ID}/../../${OTHER_EAN}/${ID}/thumb.jpg`,
    `/images/${EAN}/${ID}/thumb.jpg`,
    `/etc/passwd`,
    `/Volumes/main/brickfill/evidence/x/pilot.json`,
    `images/${EAN}/${ID}/thumb.jpg/`,
    `images/${EAN}/${ID}/thumb.jpg\0.png`,
    `images/${EAN}/${ID}/thumb.svg`,
    `images/${EAN}/${ID}/thumb.html`,
    `images/${EAN}/${ID}/original.svg`,
    `images/${EAN}/${ID}/thumb.jpg?x=1`,
    `images/${EAN}/${ID}\\thumb.jpg`,
    `images/${EAN}/${ID}/%2e%2e/thumb.jpg`,
    `images/${EAN}//${ID}/thumb.jpg`,
    `IMAGES/${EAN}/${ID}/thumb.jpg`,
    `images/${EAN}/${ID}/other.jpg`,
    `images/${EAN}/${ID}`,
    '',
  ])('refuses the poisoned stored path %j', (path) => {
    expect(resolveVariant(row({ thumb_path: path }), 'thumb', bind)).toBeNull();
    expect(resolveVariant(row({ original_path: path }), 'original', bind)).toBeNull();
  });

  it.each([
    '',
    'thumb/../original',
    '../thumb',
    'THUMB',
    'thumb ',
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
    'file',
    'raw',
  ])('refuses the variant name %j (closed list)', (variant) => {
    expect(resolveVariant(row(), variant, bind)).toBeNull();
  });

  it('fixes the content type by the extension, and by the stored format for an original (no type confusion)', () => {
    expect(resolveVariant(row({ format: 'PNG' }), 'original', bind)).toBeNull(); // .jpg file stored as PNG
    expect(resolveVariant(row({ format: null }), 'original', bind)).toBeNull();
    expect(
      resolveVariant(row({ original_path: `images/${EAN}/${ID}/original.png`, format: 'PNG' }), 'original', bind)
        ?.contentType
    ).toBe('image/png');
    expect(resolveVariant(row({ thumb_path: null }), 'thumb', bind)).toBeNull();
  });

  it('sends a served image with nosniff, a sandbox CSP, a private immutable cache and a fixed type', () => {
    const file = resolveVariant(row(), 'normalized', bind)!;
    const headers = imageFileHeaders(file, 'f'.repeat(64), 10);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Content-Security-Policy']).toBe('sandbox');
    expect(headers['Cache-Control']).toContain('private');
    expect(headers['Content-Type']).toBe('image/jpeg');
    expect(headers['Content-Disposition']).toBe('inline');
  });

  it('puts the original variant behind review.act in the source (a requester sees only the processed variants)', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(join(__dirname, '..', 'routes', 'image-routes.ts'), 'utf8');
    expect(source).toMatch(/variant === 'original' && !\(await can\(req, 'review\.act'\)\)/);
    expect(table.find((r) => key(r) === 'GET /api/products/:ean/images/:id/file/:variant')).toBeDefined();
  });
});

// --- export (BE-8) ------------------------------------------------------------------------------------------------

describe('audit export (BE-8): a cell can never be run as a formula', () => {
  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\t=1', '\r=1', '=HYPERLINK("http://evil","x")', "=cmd|' /C calc'!A0"])(
    'neutralizes %j',
    (value) => {
      const cell = csvCell(value);
      expect(cell.replace(/^"/, '')).toMatch(/^'/);
    }
  );

  it('neutralizes a formula in any exported column, not only the first', () => {
    const line = csvLine({ reason: '=1+1', actor: '+evil', field_key: '@x', before: '-1', after: 'fine' });
    const cells = line.trimEnd().split(',');
    expect(cells.filter((cell) => /^"?[=+@-]/.test(cell))).toEqual([]);
  });

  it('quotes embedded quotes, commas and newlines (no extra cell, no extra row)', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
  });

  it('keeps JSON lines one object per line whatever the text holds', () => {
    const line = jsonlLine({ reason: 'a\nb=1+1', actor: '"' });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd().includes('\n')).toBe(false);
    expect(JSON.parse(line).reason).toBe('a\nb=1+1');
  });
});

// --- uploads (IMG-5, S7): what the server accepts as an image -----------------------------------------------------

describe('upload type confusion (IMG-5 F18): the bytes decide, never the declared type', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
  const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]);

  it('accepts exactly PNG, JPEG and WebP by their magic bytes', () => {
    expect(detectImage(PNG)).toBe('png');
    expect(detectImage(JPEG)).toBe('jpg');
    expect(detectImage(WEBP)).toBe('webp');
  });

  it.each([
    ['zero bytes', Buffer.alloc(0)],
    ['an SVG with a script', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['an HTML page', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['a GIF', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')],
    ['an AVIF', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(16)])],
    ['a PDF', Buffer.from('%PDF-1.7\n')],
    ['a ZIP', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])],
    ['a Windows executable', Buffer.from('MZ\x90\x00', 'latin1')],
    [
      'a RIFF file that is not WebP',
      Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16)]),
    ],
    ['a PNG signature cut short', PNG.subarray(0, 7)],
    ['a JPEG signature cut short', JPEG.subarray(0, 2)],
    ['an image preceded by a byte', Buffer.concat([Buffer.from(' '), PNG])],
    ['a polyglot that starts as HTML and carries a PNG', Buffer.concat([Buffer.from('<html>'), PNG])],
  ])('refuses %s', (_name, body) => {
    expect(detectImage(body)).toBeUndefined();
  });

  it('stops reading a body at the size cap and answers "too large" (undefined), however it is split into chunks', async () => {
    const stream = (chunks: Buffer[]) => Readable.from(chunks) as never;
    const cap = 1024;
    expect((await readBody(stream([Buffer.alloc(cap)]), cap))?.length).toBe(cap);
    expect(await readBody(stream([Buffer.alloc(cap + 1)]), cap)).toBeUndefined();
    expect(await readBody(stream(Array.from({ length: cap + 1 }, () => Buffer.alloc(1))), cap)).toBeUndefined();
    expect((await readBody(stream([]), cap))?.length).toBe(0); // zero bytes read fine; detectImage then refuses them
    expect(MAX_SCREENSHOT_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe('the audit tables are never rewritten by the app (BE-8)', () => {
  it('has no route that edits or deletes an audit or settings event', () => {
    const history = table.filter((route) => /audit|events?\b/.test(route.path) && route.method !== 'get');
    expect(history.map(key)).toEqual([]);
  });
});
