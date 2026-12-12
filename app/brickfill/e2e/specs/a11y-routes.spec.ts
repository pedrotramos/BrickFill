import { expect, test } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { LANGUAGES, ROUTES, SCHEMES, settle, useLanguage, useScheme } from '../support/polish';

/**
 * FE-9: axe (WCAG 2.2 A and AA tags) on every route, in light and dark, in English and Portuguese. Any violation of any
 * impact fails, not only serious and critical. Read-only: the admin sees every route, nothing is written.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

for (const language of LANGUAGES) {
  for (const route of ROUTES) {
    test(`axe is clean on ${route.name} (${language}, light and dark)`, async ({ page }, testInfo) => {
      await useLanguage(page, language);
      await page.goto(route.path);
      await settle(page, language);
      for (const scheme of SCHEMES) {
        await useScheme(page, scheme);
        await settle(page);
        const result = await scan(page, testInfo, `${route.name}-${language}-${scheme}`);
        expect(result.all, `${route.path} ${language} ${scheme}`).toEqual([]);
      }
    });
  }
}
