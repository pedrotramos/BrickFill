import { expect, test, type Browser, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';

/**
 * FE-7 Rules (ui-spec §4.9): one screen per category with five sections, the origin of every value from the server's
 * `explain`, a draft with a sticky save bar, a leave guard, the 409 of two sessions, and the old Configure links.
 * Specs that save use their own subcategory (S-BLEND, S-SMART), so they never depend on each other.
 */

const HEADPHONES = 'S-HEAD';
const BLENDERS = 'S-BLEND';
const SMARTPHONES = 'S-SMART';

// The read-only checks run as the requester; only the tests that edit rules need the admin.
test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });
const asAdmin = { extraHTTPHeaders: { 'X-Dev-User': USERS.admin } };

// Fixture mode counts reads (300 a minute, refilled 5 a second) per address, so every spec shares one bucket, and this
// file reads a lot. Without this pause the specs that follow flaked on 429 in 3 of 3 full runs (QA-2 will give fixture
// mode a per-user bucket: delete it then).
const COOL_DOWN_MS = 30_000;
test.afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, COOL_DOWN_MS));
});

async function openRules(page: Page, id: string, section = 'title') {
  await page.goto(`/rules/${id}?section=${section}`);
  await waitForScreen(page, 'rules-category');
  await expect(page.getByTestId(`rules-section-${section}`).or(page.getByTestId('rules-empty-images'))).toBeVisible();
}

async function sessionAs(browser: Browser, user: string) {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': user } });
  return { context, page: await context.newPage() };
}

test('a category has five sections; every rule says where its value comes from; none has a serious axe violation', async ({
  page,
}, testInfo) => {
  // one load, then the tabs: the screen keeps what it read, so this costs the server (and its read limit) one visit
  await openRules(page, HEADPHONES, 'source');
  const tabs = page.getByTestId('rules-sections').getByRole('link');
  await expect(tabs).toHaveText(['Source', 'Title & fact sheet', 'Attributes', 'Instructions', 'Images']);

  for (const section of ['source', 'title', 'attributes', 'instructions', 'images'] as const) {
    await page.getByTestId(`rules-tab-${section}`).click();
    await expect(page.getByTestId(`rules-tab-${section}`)).toHaveAttribute('aria-current', 'page');
    if (section === 'source' || section === 'title' || section === 'images') {
      await expect(page.getByTestId(`rules-section-${section}`)).toBeVisible();
      const rules = page.locator('[data-rule]');
      const origins = page.locator('[data-testid^="rule-origin-"]');
      expect(await rules.count()).toBeGreaterThan(0);
      expect(await origins.count()).toBe(await rules.count());
      for (const origin of await origins.all()) await expect(origin).toContainText('From:');
    }
    await page.waitForTimeout(700); // the section's own reads, and its transitions
    const result = await scan(page, testInfo, `rules-${section}`);
    expect({ section, serious: result.serious, critical: result.critical, rules: result.rules }).toEqual({
      section,
      serious: 0,
      critical: 0,
      rules: [],
    });
    if (section === 'title') {
      await testInfo.attach('rules-title.png', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      });
    }
  }
});

test.describe('editing as the admin', () => {
  test.use(asAdmin);

  test('editing a rule shows the live preview and a sticky save bar; saving records a revision and the new origin', async ({
    page,
  }, testInfo) => {
    await openRules(page, BLENDERS, 'title');
    await expect(page.getByTestId('rules-save-bar')).toHaveCount(0);
    const maxLength = page.getByRole('spinbutton', { name: 'Title: maximum length' });
    await maxLength.fill('40');
    await expect(page.getByTestId('rules-save-bar')).toBeVisible();
    await expect(page.getByTestId('rules-save-bar')).toContainText('Unsaved changes');
    await expect(page.getByTestId('rules-save-bar')).toContainText('1 change');
    await expect(page.getByTestId('rules-preview-count')).toContainText('of 40 characters');
    await expect(page.getByTestId('rules-preview-changes')).toContainText('Title: maximum length');
    await testInfo.attach('rules-draft.png', { body: await page.screenshot(), contentType: 'image/png' });

    await page.getByLabel('Reason (optional)').fill('Marketplace cuts titles at 40');
    await page.getByTestId('rules-save').click();
    await expect(page.getByTestId('rules-save-bar')).toHaveCount(0);
    await expect(page.getByTestId('rules-revision')).toContainText('Revision 1');
    await expect(page.getByTestId('rule-origin-title_max_length')).toContainText('From: Subcategory');
    await expect(maxLength).toHaveValue('40');

    // the old value is still there to go back to: "Use the inherited value" then Save removes the override again
    await page.getByTestId('rule-reset-title_max_length').click();
    await expect(page.getByTestId('rules-save-bar')).toContainText('1 change');
    await page.getByTestId('rules-save').click();
    await expect(page.getByTestId('rules-save-bar')).toHaveCount(0);
    await expect(page.getByTestId('rule-origin-title_max_length')).toContainText('From: Profile');
    await expect(maxLength).toHaveValue('150');
  });

  test('a save of two records whose second request fails says what is saved and what is pending, and a retry finishes it', async ({
    page,
    request,
  }) => {
    const template = await request.put('/api/category-templates/blenders', {
      headers: { 'X-Dev-User': USERS.admin },
      data: {
        name: 'Blenders',
        match: {
          department_ids: [],
          category_ids: [],
          subcategory_ids: [BLENDERS],
          department_names: [],
          category_names: [],
          subcategory_names: [],
          synonyms: [],
        },
        overrides: { title_order: ['brand', 'model'] },
        active: true,
        expectedRevision: 0,
      },
    });
    expect(template.status()).toBe(200);
    await openRules(page, BLENDERS, 'title');
    // one change held by the template (its own record) and one that becomes the category's override
    await page.getByRole('button', { name: /Move up: Model/ }).click();
    await page.getByRole('spinbutton', { name: 'Title: maximum length' }).fill('45');
    await expect(page.getByTestId('rules-save-bar')).toContainText('2 changes');
    await expect(page.getByTestId('rules-save-bar')).toContainText('Blenders');

    await page.route('**/api/settings/subcategory/S-BLEND', (route) =>
      route.fulfill({ status: 500, json: { code: 'SETTINGS_SAVE_FAILED', error: 'x' } })
    );
    await page.getByTestId('rules-save').click();
    const pending = page.getByTestId('rules-pending');
    await expect(pending).toBeVisible();
    await expect(pending).toContainText('The template was saved');
    await expect(pending).toContainText("The category's override was not");
    await expect(pending).toContainText('Title: maximum length');
    // nothing typed is lost: the failed change is still a draft, the saved one no longer is
    await expect(page.getByTestId('rules-save-bar')).toContainText('1 change');
    await expect(page.getByRole('spinbutton', { name: 'Title: maximum length' })).toHaveValue('45');
    await expect(page.getByTestId('rule-origin-title_order')).toContainText('rev 2');

    await page.unroute('**/api/settings/subcategory/S-BLEND');
    await page.getByTestId('rules-save').click();
    await expect(page.getByTestId('rules-save-bar')).toHaveCount(0);
    await expect(page.getByTestId('rules-pending')).toHaveCount(0);
    await expect(page.getByRole('spinbutton', { name: 'Title: maximum length' })).toHaveValue('45');
    await expect(page.getByTestId('rule-origin-title_max_length')).toContainText('From: Subcategory');
  });

  test('Discard drops the draft, and leaving with unsaved changes asks first', async ({ page }) => {
    await openRules(page, SMARTPHONES, 'title');
    await page.getByRole('spinbutton', { name: 'Title: maximum length' }).fill('60');
    await expect(page.getByTestId('rules-save-bar')).toBeVisible();

    // a navigation inside the app is intercepted
    await page.getByRole('link', { name: 'Overview' }).first().click();
    const dialog = page.getByTestId('rules-leave-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep editing' }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/rules\/S-SMART/);
    await expect(page.getByRole('spinbutton', { name: 'Title: maximum length' })).toHaveValue('60');

    await page.getByTestId('rules-discard').click();
    await expect(page.getByTestId('rules-save-bar')).toHaveCount(0);
    await expect(page.getByRole('spinbutton', { name: 'Title: maximum length' })).toHaveValue('150');

    // without a draft nothing stands in the way
    await page.getByRole('link', { name: 'Overview' }).first().click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('two sessions saving the same category: the second gets the conflict dialog and keeps its draft', async ({
    browser,
  }) => {
    const first = await sessionAs(browser, USERS.admin);
    const second = await sessionAs(browser, USERS.admin);
    try {
      // Both open the same category with no override saved, so both expect version 0.
      await openRules(first.page, SMARTPHONES, 'title');
      await openRules(second.page, SMARTPHONES, 'title');
      await first.page.getByRole('spinbutton', { name: 'Title: maximum length' }).fill('50');
      await first.page.getByTestId('rules-save').click();
      await expect(first.page.getByTestId('rules-save-bar')).toHaveCount(0);

      const stale = second.page.getByRole('spinbutton', { name: 'Title: maximum length' });
      await stale.fill('60');
      await second.page.getByTestId('rules-save').click();
      const dialog = second.page.getByTestId('conflict-dialog');
      await expect(dialog).toBeVisible();
      // the draft survives the refusal; "Keep mine" closes the dialog and lets the next Save go through
      await second.page.getByTestId('conflict-keep-mine').click();
      await expect(dialog).toBeHidden();
      await expect(second.page.getByTestId('rules-save-bar')).toBeVisible();
      await expect(stale).toHaveValue('60');
      await second.page.getByTestId('rules-save').click();
      await expect(second.page.getByTestId('rules-save-bar')).toHaveCount(0);
      await expect(second.page.getByTestId('rules-revision')).toContainText('Revision 2');
    } finally {
      await first.context.close();
      await second.context.close();
    }
  });
});

test('old Configure links land on the matching section of Rules', async ({ page }) => {
  const cases = [
    { from: '/settings', to: /\/rules\?section=settings$/, tab: 'Source' },
    { from: '/templates', to: /\/rules\?section=templates$/, tab: 'Title & fact sheet' },
    { from: '/attributes', to: /\/rules\?section=attributes$/, tab: 'Attributes' },
    { from: '/instructions', to: /\/rules\?section=instructions$/, tab: 'Instructions' },
  ];
  for (const item of cases) {
    await page.goto(item.from);
    await expect(page).toHaveURL(item.to);
    await expect(page.getByTestId('rules-workspace')).toBeVisible();
    await expect(page.getByRole('link', { name: item.tab, exact: true })).toHaveAttribute('aria-current', 'page');
  }
});

test('a reviewer reads every rule and where it comes from, but cannot change one', async ({ browser }) => {
  const { context, page } = await sessionAs(browser, USERS.reviewer);
  try {
    await openRules(page, HEADPHONES, 'title');
    await expect(page.getByTestId('rules-readonly')).toBeVisible();
    await expect(page.getByRole('spinbutton', { name: 'Title: maximum length' })).toBeDisabled();
    await expect(page.getByTestId('rule-origin-title_max_length')).toContainText('From:');
  } finally {
    await context.close();
  }
});

test('an unknown category says so instead of showing an empty screen', async ({ page }) => {
  await page.goto('/rules/NOPE-123?section=title');
  await expect(page.getByText('This department, category or subcategory is not in the catalog.')).toBeVisible();
});

test('no CSP violation on Rules', async ({ page }) => {
  const consoleCsp: string[] = [];
  page.on('console', (message) => {
    if (/content security policy|violates the following/i.test(message.text())) consoleCsp.push(message.text());
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __cspViolations: string[] }).__cspViolations = seen;
    document.addEventListener('securitypolicyviolation', (event) => {
      seen.push(`${event.violatedDirective} blocked ${event.blockedURI || '(inline/eval)'}: ${event.sample}`);
    });
  });
  for (const path of [
    `/rules/${HEADPHONES}?section=title`,
    '/rules?section=source',
    `/rules/${HEADPHONES}?section=attributes`,
  ]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(800);
  }
  const violations = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations);
  expect(violations).toEqual([]);
  expect(consoleCsp).toEqual([]);
});

test.describe('phone', () => {
  test.use({ ...asAdmin, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('touch targets are 44 px and the save bar clears the tab bar', async ({ page }, testInfo) => {
    await openRules(page, BLENDERS, 'title');
    await page.getByRole('spinbutton', { name: 'Title: maximum length' }).fill('55');
    const bar = page.getByTestId('rules-save-bar');
    await expect(bar).toBeVisible();
    const tabs = page.getByTestId('shell-bottom-tabs');
    const [barBox, tabsBox] = [await bar.boundingBox(), await tabs.boundingBox()];
    expect(barBox && tabsBox && barBox.y + barBox.height <= tabsBox.y + 1).toBe(true);
    for (const locator of [
      page.getByTestId('rules-save'),
      page.getByTestId('rules-discard'),
      page.getByTestId('rules-tab-title'),
      page.getByRole('spinbutton', { name: 'Title: maximum length' }),
    ]) {
      await locator.scrollIntoViewIfNeeded();
      const box = await locator.boundingBox();
      expect(box?.height ?? 0, `${await locator.evaluate((el) => el.outerHTML.slice(0, 60))}`).toBeGreaterThanOrEqual(
        43.5
      );
    }
    await testInfo.attach('rules-phone.png', { body: await page.screenshot(), contentType: 'image/png' });
  });
});
