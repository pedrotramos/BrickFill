import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { USERS } from '../support/fixture';

/**
 * QA-3 security regressions against the real app in fixture mode, over HTTP (no browser needed): the origin check, the role
 * matrix over the live routes, the evidence and image file routes, the headers on each class of route, and the rate limit.
 * Each test says which control it protects and fails if that control is removed. Runs on its own server (see
 * playwright.config.ts), so the rate-limit burst here touches nobody else's budget.
 *
 * Fixture mode always names a person (X-Dev-User, default the reviewer), so "no identity → 401" cannot be reached over
 * HTTP here; server/security/regressions.test.ts covers it on every route of the table.
 */

const PRODUCT = '7900000001065'; // five image candidates in the fixture
const OTHER_PRODUCT = '7900000001072'; // no images
const as = (user: string) => ({ 'X-Dev-User': user });

async function me(request: APIRequestContext, user: string) {
  const response = await request.get('/api/me', { headers: as(user) });
  expect(response.status()).toBe(200);
  return (await response.json()) as { capabilities: string[]; roles: string[] };
}

async function firstImageId(request: APIRequestContext, ean = PRODUCT): Promise<string> {
  const response = await request.get(`/api/products/${ean}/images`, { headers: as(USERS.reviewer) });
  expect(response.status()).toBe(200);
  const gallery = (await response.json()) as { images: { id: string }[] };
  return gallery.images[0]!.id;
}

const code = async (response: APIResponse) => ((await response.json()) as { code?: string }).code;

test.describe('origin check (SEC-1 F9)', () => {
  const WRITES: [string, string][] = [
    ['PUT', '/api/settings'],
    ['POST', '/api/enrichment/requests'],
    ['POST', '/api/runs/retry'],
    ['PUT', `/api/products/${PRODUCT}/review`],
    ['POST', `/api/products/${PRODUCT}/attribute-overrides`],
    ['PUT', `/api/products/${PRODUCT}/images/set`],
    ['PUT', '/api/team/members'],
    ['POST', '/api/review/batch'],
  ];

  for (const [method, path] of WRITES) {
    test(`origin check: ${method} ${path} from a foreign Origin is refused with 403 even for an admin`, async ({
      request,
    }) => {
      const response = await request.fetch(path, {
        method,
        headers: { ...as(USERS.admin), Origin: 'https://evil.example' },
        data: {},
      });
      expect(response.status()).toBe(403);
      expect(await code(response)).toBe('CROSS_ORIGIN_FORBIDDEN');
    });
  }

  test('origin check: Sec-Fetch-Site cross-site is refused even with no Origin header', async ({ request }) => {
    const response = await request.put('/api/settings', {
      headers: { ...as(USERS.admin), 'Sec-Fetch-Site': 'cross-site' },
      data: {},
    });
    expect(response.status()).toBe(403);
    expect(await code(response)).toBe('CROSS_ORIGIN_FORBIDDEN');
  });

  test('origin check: the opaque Origin "null" (sandboxed frames, data: pages) is refused', async ({ request }) => {
    const response = await request.put('/api/settings', { headers: { ...as(USERS.admin), Origin: 'null' }, data: {} });
    expect(response.status()).toBe(403);
  });

  test('origin check: the evidence upload needs the X-BrickFill-Upload header an HTML form cannot send', async ({
    request,
  }) => {
    const url = `/api/products/${PRODUCT}/attributes/color/evidence-files`;
    const without = await request.post(url, {
      headers: { ...as(USERS.reviewer), 'Content-Type': 'image/png' },
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(without.status()).toBe(403);
    expect(await code(without)).toBe('UPLOAD_HEADER_REQUIRED');
  });

  test('origin check: a safe read is never blocked by it, whatever the Origin', async ({ request }) => {
    const response = await request.get('/api/me', {
      headers: { ...as(USERS.reviewer), Origin: 'https://evil.example' },
    });
    expect(response.status()).toBe(200);
  });
});

test.describe('role matrix over the live routes (BE-4 F1)', () => {
  // [method, path with fixed ids, capability]: the body is empty or invalid on purpose, so a route that lets the person
  // through answers 4xx from its own validation and never writes anything
  const ROUTES: [string, string, string][] = [
    ['PUT', `/api/products/${PRODUCT}/review`, 'review.decide'],
    ['POST', `/api/products/${PRODUCT}/attribute-overrides`, 'review.act'],
    ['DELETE', `/api/products/${PRODUCT}/attribute-overrides/color`, 'review.act'],
    ['POST', `/api/products/${PRODUCT}/attributes/color/evidence`, 'review.act'],
    ['DELETE', `/api/products/${PRODUCT}/attributes/color/evidence/0`, 'review.act'],
    ['PUT', `/api/products/${PRODUCT}/attributes/color/check`, 'review.act'],
    ['PUT', '/api/criticality/sub-x/attr-x', 'rules.edit'],
    ['PUT', '/api/settings', 'rules.edit'],
    ['PUT', '/api/settings/category/x', 'rules.edit'],
    ['DELETE', '/api/settings/category/x', 'rules.edit'],
    ['PUT', '/api/category-templates/x', 'rules.edit'],
    ['PUT', '/api/attribute-requirements/sub-x/attr-x', 'rules.edit'],
    ['PUT', '/api/agent-instructions', 'rules.edit'],
    ['POST', '/api/agent-instructions/1/restore', 'rules.edit'],
    ['POST', '/api/enrichment/requests', 'enrich.request'],
    ['POST', '/api/enrichment/plan', 'enrich.request'],
    ['POST', '/api/runs/retry', 'enrich.request'],
    ['POST', '/api/runs/not-a-run/cancel', 'enrich.request'],
    ['PUT', '/api/team/members', 'team.manage'],
    ['PUT', '/api/team/limits', 'budget.manage'],
    ['GET', '/api/team/members', 'team.manage'],
    ['GET', '/api/team/budget', 'budget.manage'],
    ['GET', '/api/audit/export?format=nope', 'audit.export'],
    ['PUT', `/api/products/${PRODUCT}/images/set`, 'review.act'],
    ['POST', `/api/products/${PRODUCT}/images/${'a'.repeat(32)}/reject`, 'review.act'],
    ['POST', `/api/products/${PRODUCT}/images/${'a'.repeat(32)}/restore`, 'review.act'],
    ['PUT', `/api/products/${PRODUCT}/images/${'a'.repeat(32)}/rights`, 'review.act'],
    ['POST', `/api/products/${PRODUCT}/images/uploads`, 'review.act'],
    ['GET', '/api/runs', 'runs.read'],
    ['GET', '/api/catalog/products', 'catalog.read'],
    ['GET', '/api/review/batch/eligibility?categoryId=x', 'review.batch'],
    ['POST', '/api/review/batch', 'review.batch'],
    ['GET', '/api/review/batch/not-a-batch', 'review.batch'],
    ['PUT', `/api/review/batch/not-a-batch/sample/${PRODUCT}`, 'review.batch'],
    ['POST', '/api/review/batch/not-a-batch/release', 'review.batch'],
    ['POST', '/api/review/batch/not-a-batch/cancel', 'review.batch'],
  ];

  // written out, not read from the server: what each fixture user must hold (review.batch depends on the workspace setting)
  const HOLDS: Record<string, string[]> = {
    reviewer: ['catalog.read', 'audit.read', 'runs.read', 'review.act', 'review.decide'],
    requester: ['catalog.read', 'audit.read', 'runs.read', 'enrich.request'],
    admin: [
      'catalog.read',
      'audit.read',
      'runs.read',
      'review.act',
      'review.decide',
      'review.batch',
      'enrich.request',
      'rules.edit',
      'team.manage',
      'budget.manage',
      'audit.export',
      'enrich.cancel.any',
    ],
  };

  for (const user of Object.values(USERS)) {
    test(`roles: the capabilities of the ${user} are exactly the designed ones`, async ({ request }) => {
      const held = (await me(request, user)).capabilities;
      for (const capability of HOLDS[user]!) expect(held, `${user} should hold ${capability}`).toContain(capability);
      const extra = held.filter((capability) => !HOLDS[user]!.includes(capability) && capability !== 'review.batch');
      expect(extra, `${user} must not hold more`).toEqual([]);
      if (user === USERS.requester) expect(held).not.toContain('review.batch');
    });

    test(`roles: the ${user} gets 403 on every route whose capability it lacks, and passes the guard on the rest`, async ({
      request,
    }) => {
      const held = (await me(request, user)).capabilities;
      for (const [method, path, capability] of ROUTES) {
        const response = await request.fetch(path, {
          method,
          headers: as(user),
          data: method === 'GET' ? undefined : {},
        });
        const allowed = held.includes(capability);
        const label = `${user} ${method} ${path} (${capability})`;
        if (allowed) {
          expect([401, 403, 429], label).not.toContain(response.status());
          // an empty or invalid body must never succeed: a 2xx here would mean a write went through
          if (method !== 'GET') expect(response.status(), label).toBeGreaterThanOrEqual(400);
        } else {
          expect(response.status(), label).toBe(403);
        }
      }
    });
  }

  test('roles: only an admin may export the audit log, and the export neutralizes spreadsheet formulas', async ({
    request,
  }) => {
    for (const user of [USERS.reviewer, USERS.requester]) {
      const refused = await request.get('/api/audit/export?format=csv', { headers: as(user) });
      expect(refused.status(), user).toBe(403);
      expect(await code(refused)).toBe('AUDIT_EXPORT_FORBIDDEN');
    }
    const allowed = await request.get('/api/audit/export?format=csv', { headers: as(USERS.admin) });
    expect(allowed.status()).toBe(200);
    expect(allowed.headers()['content-type']).toContain('text/csv');
    const rows = (await allowed.text()).split('\r\n').slice(1).filter(Boolean);
    // no cell starts with a formula character: the export prefixes those with a quote
    for (const row of rows) {
      for (const cell of row.match(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g) ?? []) {
        expect(cell.replace(/,$/, '').replace(/^"/, ''), row.slice(0, 80)).not.toMatch(/^[=+\-@\t\r]/);
      }
    }
  });
});

test.describe('evidence files (SEC-1 F8)', () => {
  for (const action of ['list', 'preview']) {
    test(`evidence policy: ${action} of the evidence volume is denied`, async ({ request }) => {
      const response = await request.get(`/api/files/evidence/${action}?path=/`, { headers: as(USERS.admin) });
      expect(response.status()).toBe(403);
    });
  }

  for (const path of [
    '/etc/passwd',
    '/Volumes/main/brickfill/evidence/../../../etc/passwd',
    '/Volumes/main/brickfill/evidence/%2e%2e/x',
    '/Volumes/main/brickfill/evidence/notes.txt',
    'relative/path.png',
    '/Volumes/main/brickfill/evidence/',
  ]) {
    test(`evidence policy: reading ${path} (traversal, off-layout, non-canonical) is denied`, async ({ request }) => {
      for (const action of ['raw', 'download', 'metadata']) {
        const response = await request.get(`/api/files/evidence/${action}?path=${encodeURIComponent(path)}`, {
          headers: as(USERS.admin),
        });
        expect(response.status(), `${action} ${path}`).toBe(403);
      }
    });
  }

  test('evidence policy: nobody writes, deletes or creates folders through the generic file routes', async ({
    request,
  }) => {
    for (const volume of ['evidence', 'manual_evidence']) {
      for (const [method, path] of [
        ['POST', `/api/files/${volume}/upload?path=/x.png`],
        ['DELETE', `/api/files/${volume}?path=/x.png`],
        ['POST', `/api/files/${volume}/mkdir`],
      ] as const) {
        const response = await request.fetch(path, {
          method,
          headers: { ...as(USERS.admin), 'X-BrickFill-Upload': '1' },
          data: {},
        });
        expect(response.status(), `${method} ${path}`).toBeGreaterThanOrEqual(400);
        expect([200, 201, 204]).not.toContain(response.status());
      }
    }
  });
});

test.describe('image file route (IMG-5 F18)', () => {
  test('image route: serves its own image variants with a fixed type, nosniff, a sandbox CSP and a private cache', async ({
    request,
  }) => {
    const id = await firstImageId(request);
    const response = await request.get(`/api/products/${PRODUCT}/images/${id}/file/thumb`, {
      headers: as(USERS.reviewer),
    });
    expect(response.status()).toBe(200);
    const headers = response.headers();
    expect(headers['content-type']).toBe('image/jpeg');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['content-security-policy']).toBe('sandbox');
    expect(headers['cache-control']).toContain('private');
  });

  test("image route: another product's id answers 404 for the right image id on the wrong product", async ({
    request,
  }) => {
    const id = await firstImageId(request);
    for (const user of [USERS.reviewer, USERS.requester, USERS.admin]) {
      for (const variant of ['thumb', 'preview', 'normalized']) {
        const response = await request.get(`/api/products/${OTHER_PRODUCT}/images/${id}/file/${variant}`, {
          headers: as(user),
        });
        expect(response.status(), `${user} ${variant}`).toBe(404);
      }
    }
  });

  test('image route: a poisoned id, ean or variant never reaches a file (path traversal, NUL, encodings, closed variant list)', async ({
    request,
  }) => {
    const id = await firstImageId(request);
    const attempts = [
      `/api/products/${PRODUCT}/images/${id}/file/..%2f..%2fetc%2fpasswd`,
      `/api/products/${PRODUCT}/images/${id}/file/thumb%00.png`,
      `/api/products/${PRODUCT}/images/${id}/file/THUMB`,
      `/api/products/${PRODUCT}/images/${id}/file/raw`,
      `/api/products/${PRODUCT}/images/..%2f${id}/file/thumb`,
      `/api/products/${PRODUCT}/images/%2e%2e%2f%2e%2e%2f${id}/file/thumb`,
      `/api/products/..%2f${PRODUCT}/images/${id}/file/thumb`,
      `/api/products/${PRODUCT}/images/${'0'.repeat(32)}/file/thumb`,
      `/api/products/${PRODUCT}/images/${id}/file/..%5c..%5cetc`,
      `/api/products/${PRODUCT}/images/${id}/file/__proto__`,
    ];
    for (const path of attempts) {
      const response = await request.get(path, { headers: as(USERS.reviewer) });
      expect(response.status(), path).toBeGreaterThanOrEqual(400);
      expect(response.status(), path).toBeLessThan(500);
      expect(response.headers()['content-type'] ?? '', path).not.toContain('image/');
    }
  });

  test('image route: the original photo needs review.act, a requester sees only the processed variants', async ({
    request,
  }) => {
    const id = await firstImageId(request);
    const denied = await request.get(`/api/products/${PRODUCT}/images/${id}/file/original`, {
      headers: as(USERS.requester),
    });
    expect(denied.status()).toBe(403);
    const allowed = await request.get(`/api/products/${PRODUCT}/images/${id}/file/original`, {
      headers: as(USERS.reviewer),
    });
    expect(allowed.status()).toBe(200);
    const processed = await request.get(`/api/products/${PRODUCT}/images/${id}/file/preview`, {
      headers: as(USERS.requester),
    });
    expect(processed.status()).toBe(200);
  });

  test('image upload: the guarded route refuses a foreign origin, and needs review.act and the upload header', async ({
    request,
  }) => {
    const url = `/api/products/${PRODUCT}/images/uploads`;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const foreign = await request.post(url, {
      headers: { ...as(USERS.reviewer), Origin: 'https://evil.example' },
      data: png,
    });
    expect(foreign.status()).toBe(403);
    expect(await code(foreign)).toBe('CROSS_ORIGIN_FORBIDDEN');
    const requester = await request.post(url, { headers: as(USERS.requester), data: png });
    expect(requester.status()).toBe(403);
  });
});

test.describe('security headers (SEC-1 F5) on every class of route', () => {
  const CLASSES: [string, string, Record<string, string>][] = [
    ['the page', '/', {}],
    ['a deep link of the page', `/review/${PRODUCT}`, {}],
    ['health', '/health', {}],
    ['an API read', '/api/me', as(USERS.reviewer)],
    ['an API refusal (403)', '/api/team/members', as(USERS.requester)],
    ['an unknown API route (404)', '/api/does-not-exist', as(USERS.reviewer)],
    ['an evidence file refusal', '/api/files/evidence/list?path=/', as(USERS.reviewer)],
  ];

  for (const [name, path, headers] of CLASSES) {
    test(`headers: ${name} (${path}) carries the policy, nosniff, no framing and a strict referrer`, async ({
      request,
    }) => {
      const response = await request.get(path, { headers });
      const h = response.headers();
      expect(h['x-content-type-options']).toBe('nosniff');
      expect(h['x-frame-options']).toBe('DENY');
      expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(h['permissions-policy']).toContain('camera=()');
      const csp = h['content-security-policy'] ?? '';
      expect(csp).toContain('default-src');
      expect(csp).not.toContain("'unsafe-eval'");
      // Express's own 404 page brings a stricter policy of its own (default-src 'none'); every other answer is ours
      if (!path.startsWith('/api/does-not-exist')) {
        expect(csp).toContain("default-src 'self'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp.split('; ').find((directive) => directive.startsWith('script-src'))).not.toContain(
          "'unsafe-inline'"
        );
      }
      expect(h['content-security-policy-report-only']).toBeUndefined();
    });
  }

  test('headers: a rate-limited and a cross-origin refusal wear them too (checked in the burst below)', async ({
    request,
  }) => {
    const response = await request.put('/api/settings', {
      headers: { ...as(USERS.admin), Origin: 'https://evil.example' },
      data: {},
    });
    expect(response.status()).toBe(403);
    expect(response.headers()['x-content-type-options']).toBe('nosniff');
    expect(response.headers()['content-security-policy']).toContain("default-src 'self'");
  });
});

test.describe('rate limit (SEC-1 F6)', () => {
  test('rate limit: a burst of writes gets 429 with Retry-After, and another user is not slowed down', async ({
    request,
  }) => {
    let limited: APIResponse | undefined;
    let allowedBeforeLimit = 0;
    for (let i = 0; i < 80 && !limited; i += 1) {
      // refused by the role (403) on purpose: the limiter counts every write, and nothing is written
      const response = await request.put('/api/team/members', { headers: as(USERS.requester), data: {} });
      if (response.status() === 429) limited = response;
      else allowedBeforeLimit += 1;
    }
    expect(limited, 'a 429 within 80 writes').toBeDefined();
    expect(allowedBeforeLimit).toBeLessThanOrEqual(60);
    expect(Number(limited!.headers()['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(await code(limited!)).toBe('RATE_LIMITED');
    expect(limited!.headers()['x-content-type-options']).toBe('nosniff');

    // the same person keeps being refused while the bucket is empty ...
    const again = await request.put('/api/team/members', { headers: as(USERS.requester), data: {} });
    expect(again.status()).toBe(429);
    // ... and a different person is not affected (the dev limiter is keyed by X-Dev-User)
    const other = await request.put('/api/team/members', { headers: as(USERS.reviewer), data: {} });
    expect(other.status()).toBe(403); // the role, not the limiter
    const read = await request.get('/api/me', { headers: as(USERS.requester) });
    expect(read.status(), 'reads have a bucket of their own').toBe(200);
  });
});
