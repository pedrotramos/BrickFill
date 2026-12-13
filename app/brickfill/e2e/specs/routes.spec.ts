import { expect, test } from '@playwright/test';
import { scan } from '../support/a11y';
import { openRoute, ROUTES } from '../support/routes';
import { touchTargetFailures } from '../support/touch';

/**
 * Every route, as a gate (QA-2, widened by FE-9): axe at WCAG 2.2 AA with no violation of any impact (moderate and minor
 * too) in light and dark and in English, Brazilian Portuguese and Spanish, and, on a phone under touch emulation, every visible interactive element a 44 px
 * target. The CSP is checked on every route in csp.spec.ts. These specs only look: nothing is written.
 */

const SCHEMES = ['light', 'dark'] as const;
const LANGUAGES = [
  { code: 'en', locale: 'en-US' },
  { code: 'pt-BR', locale: 'pt-BR' },
  { code: 'es', locale: 'es' },
] as const;

for (const scheme of SCHEMES) {
  for (const language of LANGUAGES) {
    test.describe(`axe, ${scheme}, ${language.code}`, () => {
      test.use({ colorScheme: scheme, locale: language.locale });

      for (const route of ROUTES) {
        test(`${route.name} (${route.path})`, async ({ browser, baseURL }, testInfo) => {
          const context = await browser.newContext({
            baseURL,
            colorScheme: scheme,
            locale: language.locale,
            extraHTTPHeaders: { 'X-Dev-User': route.user },
          });
          try {
            const page = await context.newPage();
            await page.addInitScript((code) => window.localStorage.setItem('brickfill.language', code), language.code);
            await openRoute(page, route.path);
            await expect(page.locator('html')).toHaveAttribute('lang', language.code);
            const summary = await scan(page, testInfo, `${route.name}-${scheme}-${language.code}`.replace(/\W+/g, '-'));
            expect(summary.all, `axe violations on ${route.path}`).toEqual([]);
            expect([summary.serious, summary.critical]).toEqual([0, 0]);
          } finally {
            await context.close();
          }
        });
      }
    });
  }
}

test.describe('on a phone (coarse pointer)', () => {
  for (const route of ROUTES) {
    test(`${route.name} (${route.path}): every visible interactive element is a 44 x 44 target`, async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        extraHTTPHeaders: { 'X-Dev-User': route.user },
      });
      try {
        const page = await context.newPage();
        await openRoute(page, route.path);
        expect(await touchTargetFailures(page), `controls under 44x44 on ${route.path}`).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
});
