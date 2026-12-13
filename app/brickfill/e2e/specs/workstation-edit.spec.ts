import { expect, test, type Browser, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { EDIT_EVIDENCE as EVIDENCE, editStorage, openProduct, startEdit, waitForScreen } from '../support/review';

/**
 * Editing a value, refused: by a second tab's change (409: the typed edit survives Cancel, a reload and "Keep mine", and
 * "Keep mine" is never stale again) and by anything else (nothing is kept, the editor closes for good). Own file so the
 * workstation server's read budget pays for it (playwright.config.ts): these walks reload pages a lot.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

test.describe('two tabs editing one value', () => {
  const TYPED = { value: '512 GB', reason: 'The box says 512 GB.', excerpt: 'Storage: 512 GB internal' };
  const isOverridePost = (response: { url(): string; request(): { method(): string } }) =>
    response.url().includes('/attribute-overrides') && response.request().method() === 'POST';

  /** The second tab types an edit of Storage; the first saves another one; the second's save is then refused. */
  async function staleEdit(browser: Browser, ean: string) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
    const first = await context.newPage();
    const second = await context.newPage();
    await openProduct(first, ean);
    await openProduct(second, ean);
    const panel = await startEdit(second, 'storage');
    await panel.getByRole('textbox', { name: 'New value' }).fill(TYPED.value);
    await panel.getByRole('textbox', { name: 'Reason' }).fill(TYPED.reason);
    await panel.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
    await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(TYPED.excerpt);
    await editStorage(first, '128 GB');

    const refused = second.waitForResponse(isOverridePost);
    await panel.getByRole('button', { name: 'Save edit' }).click();
    const response = await refused;
    expect(response.status()).toBe(409);
    expect(response.request().postDataJSON()).toHaveProperty('expectedEventId');
    await expect(second.getByTestId('conflict-dialog')).toBeVisible();
    await expect(second.getByTestId('conflict-dialog')).toContainText(/storage/i);
    const stored = () =>
      second.evaluate((key) => window.sessionStorage.getItem(key), `brickfill.draft.review:${ean}:edit.storage`);
    return { context, second, panel, stored };
  }

  test('a refused edit (409) keeps what the second tab typed: through Cancel and through a reload', async ({
    browser,
  }) => {
    const { context, second, panel, stored } = await staleEdit(browser, PRODUCTS.editConflict.ean);
    try {
      // Cancel changes nothing: the editor still holds the text, and so does the browser's draft
      await second.getByTestId('conflict-cancel').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
      await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveValue(TYPED.value);
      await expect(panel.getByRole('textbox', { name: 'Reason' })).toHaveValue(TYPED.reason);
      expect(await stored()).toContain(TYPED.value);

      // a reload reads the new state and the editor comes back with the value and the reason
      await reloadAndSelectStorage(second);
      const back = second.getByTestId('evidence-panel');
      await expect(back.getByRole('textbox', { name: 'New value' })).toHaveValue(TYPED.value);
      await expect(back.getByRole('textbox', { name: 'Reason' })).toHaveValue(TYPED.reason);

      // on the new state the same words are accepted (with their evidence, which is typed again), and the draft is gone
      await back.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
      await back.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(TYPED.excerpt);
      const saved = second.waitForResponse(isOverridePost);
      await back.getByRole('button', { name: 'Save edit' }).click();
      const response = await saved;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({ attributeCode: 'storage', value: TYPED.value });
      await expect.poll(stored).toBeNull();
    } finally {
      await context.close();
    }
  });

  test('Cancel on the editor abandons a kept edit for good: the draft is dropped', async ({ browser }) => {
    const { context, second, panel, stored } = await staleEdit(browser, PRODUCTS.editAbandon.ean);
    try {
      await second.getByTestId('conflict-cancel').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
      expect(await stored()).toContain(TYPED.value);
      await panel.getByRole('button', { name: 'Cancel' }).click();
      await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveCount(0);
      expect(await stored()).toBeNull();
    } finally {
      await context.close();
    }
  });

  test('"Keep mine" keeps the typed edit, and saving it while the page is still refreshing is based on the conflict\'s event', async ({
    browser,
  }) => {
    const { context, second, panel, stored } = await staleEdit(browser, PRODUCTS.editSlowKeepMine.ean);
    // the refresh that "Keep mine" starts answers only when the test lets it (a slow network)
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await second.route(/\/api\/products\/\d+\/review$/, async (route) => {
        if (route.request().method() === 'GET') await gate;
        await route.continue();
      });
      await second.getByTestId('conflict-keep-mine').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
      // what was typed is still in the editor, and in the browser's draft until it is saved
      await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveValue(TYPED.value);
      await expect(panel.getByRole('textbox', { name: 'Reason' })).toHaveValue(TYPED.reason);
      expect(await stored()).toContain(TYPED.value);
      const saved = second.waitForResponse(isOverridePost);
      await panel.getByRole('button', { name: 'Save edit' }).click();
      const response = await saved;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({ attributeCode: 'storage', value: TYPED.value });
      await expect.poll(stored).toBeNull();
    } finally {
      release();
      await context.close();
    }
  });
});

test.describe('an edit refused for another reason than a conflict', () => {
  const TYPED = { value: '1 TB', reason: 'The spec sheet says 1 TB.', excerpt: 'Storage: 1 TB internal' };

  /** A second-tab style edit that the server refuses with a 500: the editor says so and keeps what was typed. */
  async function failedEdit(page: Page, ean: string) {
    await openProduct(page, ean);
    await page.route(
      (url) => url.pathname.endsWith('/attribute-overrides'),
      (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status: 500, json: { code: 'OVERRIDE_SAVE_FAILED' } })
          : route.continue()
    );
    const panel = await startEdit(page, 'storage');
    await panel.getByRole('textbox', { name: 'New value' }).fill(TYPED.value);
    await panel.getByRole('textbox', { name: 'Reason' }).fill(TYPED.reason);
    await panel.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
    await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(TYPED.excerpt);
    await panel.getByRole('button', { name: 'Save edit' }).click();
    await expect(panel.getByRole('alert')).toBeVisible();
    // the typed values stay in the open editor so the person can retry
    await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveValue(TYPED.value);
    await expect(panel.getByRole('textbox', { name: 'Reason' })).toHaveValue(TYPED.reason);
    const stored = () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), `brickfill.draft.review:${ean}:edit.storage`);
    return { panel, stored };
  }

  test('Cancel closes the editor and a reload does not bring it back: only a conflict is kept', async ({ page }) => {
    const { panel, stored } = await failedEdit(page, PRODUCTS.editServerError.ean);
    expect(await stored()).toBeNull();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveCount(0);
    await reloadAndSelectStorage(page);
    await expect(page.getByTestId('evidence-panel').getByRole('button', { name: 'Edit value' })).toBeVisible();
    await expect(page.getByTestId('evidence-panel').getByRole('textbox', { name: 'New value' })).toHaveCount(0);
  });
});

/**
 * Reloads the workstation and selects Storage. The reads of one person are rate limited in fixture mode: a page that
 * says "Try again" (the limiter working) gets it pressed once the limiter answers again, until the row can be picked.
 */
async function reloadAndSelectStorage(page: Page) {
  await page.reload();
  await waitForScreen(page, 'workstation');
  const retry = page.getByRole('button', { name: 'Try again' });
  const row = page.getByTestId('attribute-row-storage');
  await expect(async () => {
    await page.waitForLoadState('networkidle');
    if (await retry.isVisible()) {
      await expect
        .poll(async () => (await page.request.get('/api/review/queue/summary')).status(), {
          intervals: [500, 1_000, 2_000],
        })
        .not.toBe(429);
      await retry.click();
      await page.waitForLoadState('networkidle');
    }
    await expect(retry).toBeHidden({ timeout: 2_000 });
    for (const group of ['checked', 'verified']) {
      const toggle = page.getByTestId(`group-toggle-${group}`);
      if (
        !(await row.isVisible()) &&
        (await toggle.count()) &&
        (await toggle.getAttribute('aria-expanded')) === 'false'
      ) {
        await toggle.click();
      }
    }
    await expect(row).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 50_000, intervals: [500, 1_000, 2_000] });
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
}
