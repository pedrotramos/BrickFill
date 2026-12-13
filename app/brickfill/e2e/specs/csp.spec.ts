import { expect, test } from '@playwright/test';
import { openRoute, ROUTES } from '../support/routes';

/**
 * The app runs under its enforcing Content-Security-Policy (server/security/headers.ts, CSP_MODE unset) and must not
 * trip it: not a single `securitypolicyviolation` event and no CSP message in the console, on every route. Regression
 * for Zod's `new Function("")` probe, which strict policies report even though the throw is caught.
 */

for (const route of ROUTES) {
  test(`no CSP violation on ${route.name} (${route.path})`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Dev-User': route.user } });
    try {
      const page = await context.newPage();
      const consoleCsp: string[] = [];
      page.on('console', (message) => {
        if (/content security policy|violates the following/i.test(message.text())) consoleCsp.push(message.text());
      });
      // registered before any page script runs, so a violation raised during module evaluation is seen too
      await page.addInitScript(() => {
        const seen: string[] = [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations = seen;
        document.addEventListener('securitypolicyviolation', (event) => {
          seen.push(`${event.violatedDirective} blocked ${event.blockedURI || '(inline/eval)'}: ${event.sample}`);
        });
      });

      // the route has settled: the network is quiet and the screen is on the page
      await openRoute(page, route.path);
      // lazily built schemas and late responses have run once the page has painted twice
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      const violations = await page.evaluate(
        () => (window as unknown as { __cspViolations: string[] }).__cspViolations
      );
      expect(violations, 'securitypolicyviolation events').toEqual([]);
      expect(consoleCsp, 'console CSP messages').toEqual([]);
    } finally {
      await context.close();
    }
  });
}
