import { expect, test } from '@playwright/test';
import { PRODUCTS } from '../support/fixture';
import { openProduct } from '../support/review';

/**
 * The app runs under its enforcing Content-Security-Policy (server/security/headers.ts, CSP_MODE unset) and must not
 * trip it: not a single `securitypolicyviolation` event and no CSP message in the console, on the pages a reviewer
 * opens. Regression for Zod's `new Function("")` probe, which strict policies report even though the throw is caught.
 */

const PAGES = [
  { name: 'home', path: '/' },
  { name: 'catalog', path: '/catalog' },
  { name: 'product', path: `/review/${PRODUCTS.conflict.ean}` },
] as const;

for (const { name, path } of PAGES) {
  test(`no CSP violation on ${name} (${path})`, async ({ page }) => {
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

    if (name === 'product') await openProduct(page, PRODUCTS.conflict.ean);
    else await page.goto(path);
    await page.waitForLoadState('networkidle');
    // let lazily built schemas and late responses run
    await page.waitForTimeout(1000);

    const violations = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations);
    expect(violations, 'securitypolicyviolation events').toEqual([]);
    expect(consoleCsp, 'console CSP messages').toEqual([]);
  });
}
