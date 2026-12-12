import { expect, test, type Browser, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';
import { fadingControls, touchTargetFailures } from '../support/touch';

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
// file reads a lot. Without this pause the specs that follow flaked on 429 in 3 of 3 full runs. 60 s is a full refill
// (300 reads at 5 a second); 30 s stopped being enough once the suite grew. QA-2 will give fixture mode a per-user
// bucket: delete this then.
const COOL_DOWN_MS = 60_000;
test.afterAll(async () => {
  test.setTimeout(COOL_DOWN_MS + 15_000);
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
    await page.waitForLoadState('networkidle'); // the section's own reads
    await expect(page.getByTestId('rules-loading')).toHaveCount(0);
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
    // a saved record's origin is a link with a revision: its accessible name must contain what it shows
    const saved = await scan(page, testInfo, 'rules-title-saved-origin');
    expect({ serious: saved.serious, critical: saved.critical, rules: saved.rules }).toEqual({
      serious: 0,
      critical: 0,
      rules: [],
    });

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

  test('Discard drops the draft, switching section keeps it, and leaving with unsaved changes asks first', async ({
    page,
  }) => {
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

    // another section of the same category is not leaving: the draft stays, marked on its tab
    await page.getByTestId('rules-tab-source').click();
    await expect(page.getByTestId('rules-tab-source')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('rules-leave-dialog')).toHaveCount(0);
    await expect(page.getByTestId('rules-save-bar')).toBeVisible();
    await page.getByTestId('rules-tab-title').click();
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

test('a failed criticality read says so, keeps the table, and Retry brings the column back', async ({ page }) => {
  let failing = true;
  await page.route('**/api/criticality/**', (route) =>
    failing ? route.fulfill({ status: 500, json: { code: 'REVIEW_LOAD_FAILED', error: 'x' } }) : route.continue()
  );
  await page.goto(`/rules/${HEADPHONES}?section=attributes`);
  await waitForScreen(page, 'rules-category');
  const alert = page.getByTestId('criticality-error');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('could not be loaded');
  await expect(page.getByText('Attributes of the subcategory')).toBeVisible();
  failing = false;
  await page.getByTestId('criticality-retry').click();
  await expect(alert).toHaveCount(0);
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
  }
  const violations = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations);
  expect(violations).toEqual([]);
  expect(consoleCsp).toEqual([]);
});

test.describe('phone', () => {
  test.use({ ...asAdmin, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('every visible control of every section is a 44x44 target, none fades, and the save bar clears the tab bar', async ({
    page,
  }, testInfo) => {
    await openRules(page, BLENDERS, 'title');
    await page.getByRole('spinbutton', { name: 'Title: maximum length' }).fill('55');
    const bar = page.getByTestId('rules-save-bar');
    await expect(bar).toBeVisible();
    const [barBox, tabsBox] = [await bar.boundingBox(), await page.getByTestId('shell-bottom-tabs').boundingBox()];
    expect(barBox && tabsBox && barBox.y + barBox.height <= tabsBox.y + 1).toBe(true);
    await testInfo.attach('rules-phone.png', { body: await page.screenshot(), contentType: 'image/png' });

    for (const section of ['title', 'source', 'attributes', 'instructions', 'images']) {
      await page.getByTestId(`rules-tab-${section}`).click();
      await expect(page.getByTestId(`rules-tab-${section}`)).toHaveAttribute('aria-current', 'page');
      await page.waitForLoadState('networkidle');
      await expect(page.getByTestId('rules-loading')).toHaveCount(0);
      expect(await touchTargetFailures(page), `${section}: controls under 44x44`).toEqual([]);
      expect(await fadingControls(page), `${section}: controls that transition opacity or "all"`).toEqual([]);
    }
    // the category switcher too, open: its search field and every option of the listbox
    await page.getByRole('combobox', { name: 'Category' }).click();
    const popover = '[data-radix-popper-content-wrapper]';
    await expect(page.locator(popover).getByRole('option').first()).toBeVisible();
    expect(await touchTargetFailures(page, { root: popover }), 'open category switcher: controls under 44x44').toEqual(
      []
    );
    expect(
      await fadingControls(page, { root: popover }),
      'open category switcher: options that transition opacity or "all"'
    ).toEqual([]);
  });
});
