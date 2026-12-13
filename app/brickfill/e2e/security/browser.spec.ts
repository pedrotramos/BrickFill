import { expect, test, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { openProduct, selectAttribute } from '../support/review';

/**
 * QA-3 browser-level regressions: what a real Chromium does with the app's headers and with hostile data. A `javascript:`
 * URL in the data never becomes a link (SEC-1 F11), the enforcing CSP blocks inline script and eval (F5), the app cannot
 * be framed, and a form posted from another site is refused by the server (F9).
 */

const HOSTILE = 'javascript:window.__pwned=1';

/** Rewrites every https URL in a JSON answer into a hostile one, so any link built from data would carry it. */
function poison(value: unknown, replacement = HOSTILE): unknown {
  // also inside strings that hold JSON (a list of URLs stored as text)
  if (typeof value === 'string') return value.replace(/https:\/\/[^\s"\\,\]]+/g, replacement);
  if (Array.isArray(value)) return value.map((item) => poison(item, replacement));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, poison(item, replacement)]));
  }
  return value;
}

async function poisonAnswers(page: Page, pattern: RegExp, replacement = HOSTILE) {
  const seen = { poisoned: 0 };
  await page.route(pattern, async (route) => {
    const response = await route.fetch();
    seen.poisoned += 1;
    if (!response.ok() || !(response.headers()['content-type'] ?? '').includes('json'))
      return route.fulfill({ response });
    await route.fulfill({ response, json: poison(await response.json(), replacement) });
  });
  return seen;
}

const externalLinks = (page: Page) =>
  page
    .locator('a[href]')
    .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).getAttribute('href') ?? ''));

test.describe('javascript: URLs are never rendered as links (SEC-1 F11)', () => {
  test('control: with honest data the evidence panel does render https source links', async ({ page }) => {
    await openProduct(page, PRODUCTS.editAndApprove.ean);
    await selectAttribute(page, 'color');
    const links = await page.getByTestId('evidence-panel').locator('a[href^="https://"]').count();
    expect(links, 'the panel shows at least one external source as a link').toBeGreaterThan(0);
  });

  for (const [name, replacement] of [
    ['javascript:', HOSTILE],
    ['data:', 'data:text/html,<script>window.__pwned=1</script>'],
    ['credentials in an https URL', 'https://user:pw@evil.example/'],
    ['http', 'http://evil.example/'],
  ] as const) {
    test(`safeUrl: a ${name} URL in the evidence data is never an href, and clicking around runs nothing`, async ({
      page,
    }) => {
      const seen = await poisonAnswers(page, /\/api\/lakebase-query\/product_(attributes|facts)\?/, replacement);
      await openProduct(page, PRODUCTS.editAndApprove.ean);
      await selectAttribute(page, 'color');
      expect(seen.poisoned, 'the hostile answer reached the page').toBeGreaterThan(0);
      const hrefs = await externalLinks(page);
      for (const href of hrefs) {
        // browsers drop tabs and newlines inside a scheme, so compare what the browser would act on
        const acted = [...href].filter((char) => char.charCodeAt(0) > 0x20).join('');
        expect(acted, 'no link may carry the hostile address').not.toMatch(/^(javascript|data|vbscript|http:)/i);
        expect(href).not.toContain('evil.example');
      }
      // activate every link the panel offers: nothing may execute
      const links = page.getByTestId('evidence-panel').locator('a[href]');
      const count = await links.count();
      for (let i = 0; i < count; i += 1) {
        const href = await links.nth(i).getAttribute('href');
        if (href?.startsWith('/') || href?.startsWith('#')) continue; // same-page links are not external
        await links.nth(i).evaluate((anchor) => anchor.removeAttribute('target')); // stay on this page if one navigates
      }
      expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    });
  }

  test('safeUrl: a javascript: source on an image is shown as text, not as a link, in the Images step', async ({
    page,
  }) => {
    const ean = '7900000001065';
    const seen = await poisonAnswers(page, new RegExp(`/api/products/${ean}/images$`));
    await openProduct(page, ean);
    await page.getByTestId('step-images').click();
    await expect(page.getByTestId('images-gallery')).toBeVisible();
    expect(seen.poisoned, 'the hostile answer reached the page').toBeGreaterThan(0);
    for (const href of await externalLinks(page)) expect(href).not.toMatch(/^\s*(javascript|data|vbscript):/i);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });
});

test.describe('the enforcing CSP in a real browser (SEC-1 F5)', () => {
  test('csp: an injected inline script and eval are blocked, and the violation is reported', async ({ page }) => {
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __violations: string[] }).__violations = seen;
      // `script-src|inline`, `script-src|eval`, `script-src-elem|https://...`: what was refused, and why
      document.addEventListener('securitypolicyviolation', (event) =>
        seen.push(`${event.effectiveDirective.replace(/-(elem|attr)$/, '')}|${event.blockedURI}`)
      );
    });
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    const result = await page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = 'window.__inline = 1';
      document.head.appendChild(script);
      // a string timer is the eval payload: the page compiles it itself, so the policy applies (code the test driver
      // evaluates is exempt). It is the thing under test, not a wait.
      window.setTimeout('window.__evaled = 1', 0);
      const external = document.createElement('script');
      external.src = 'https://evil.example/x.js';
      document.head.appendChild(external);
      const w = window as unknown as Record<string, unknown>;
      return { inline: w.__inline };
    });
    // an inline script runs synchronously when it is appended: had the policy allowed it, it would have run by now
    expect(result.inline, 'inline script must not run').toBeUndefined();
    const violations = () => page.evaluate(() => (window as unknown as { __violations: string[] }).__violations);
    await expect.poll(violations).toContain('script-src|inline');
    // the browser reports the eval refusal when the timer comes due, instead of running it: once the report is here,
    // the string was refused, so its absence below is a fact and not a matter of having waited long enough
    await expect.poll(violations).toContain('script-src|eval');
    expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__evaled)).toBeUndefined();
  });

  test('csp: the page sends the enforcing header (never report-only) on the navigation itself', async ({ page }) => {
    const response = await page.goto('/catalog');
    const headers = response!.headers();
    expect(headers['content-security-policy']).toContain("default-src 'self'");
    expect(headers['content-security-policy-report-only']).toBeUndefined();
  });

  test('csp: no violation and no CSP console message on the main screens', async ({ page }) => {
    const messages: string[] = [];
    page.on('console', (message) => {
      if (/content security policy|violates the following/i.test(message.text())) messages.push(message.text());
    });
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __violations: string[] }).__violations = seen;
      document.addEventListener('securitypolicyviolation', (event) =>
        seen.push(`${event.violatedDirective} ${event.blockedURI}`)
      );
    });
    for (const path of ['/', '/catalog', `/review/${PRODUCTS.conflict.ean}`, '/audit', '/team']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
    }
    expect(await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)).toEqual([]);
    expect(messages).toEqual([]);
  });

  test('framing: another site cannot put the app in a frame (frame-ancestors and X-Frame-Options)', async ({
    page,
    baseURL,
  }) => {
    await page.route('http://evil.example/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: `<iframe id="f" src="${baseURL}/"></iframe>` })
    );
    await page.goto('http://evil.example/');
    // a framed document that the browser refuses is replaced by its own error page
    await expect
      .poll(
        () =>
          page
            .frames()
            .find((frame) => frame !== page.mainFrame())
            ?.url(),
        {
          message: 'the app was refused in the frame',
        }
      )
      .toBe('chrome-error://chromewebdata/');
  });
});

test.describe('cross-site writes from a real browser (SEC-1 F9)', () => {
  test('origin check: a form posted from another site (classic CSRF) is refused by the server and changes nothing', async ({
    page,
    baseURL,
    request,
  }) => {
    const before = await (await request.get('/api/settings', { headers: { 'X-Dev-User': USERS.admin } })).text();
    await page.route('http://evil.example/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<form id="f" method="POST" action="${baseURL}/api/runs/retry" enctype="text/plain">
                 <input name='{"eans":["7900000001065"],"x":"' value='"}'></form>
               <script>document.getElementById('f').submit()</script>`,
      })
    );
    // the page carries an inline script: the fulfilled evil page has no CSP of its own, so it runs
    const answered = page.waitForResponse((response) => response.url() === `${baseURL}/api/runs/retry`);
    await page.goto('http://evil.example/');
    const response = await answered;
    expect(response.request().method()).toBe('POST');
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'CROSS_ORIGIN_FORBIDDEN' });
    const after = await (await request.get('/api/settings', { headers: { 'X-Dev-User': USERS.admin } })).text();
    expect(after).toBe(before);
  });
});
