import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { PRODUCTS, USERS } from '../support/fixture';
import {
  EDIT_EVIDENCE as EVIDENCE,
  editStorage,
  openProduct,
  selectAttribute,
  startEdit,
  waitForScreen,
} from '../support/review';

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

/*
 * The edit bar (Zeigarnik: an unfinished task is remembered when it stays in sight; Fitts: the target sits next to the
 * work). While a value is being edited, Cancel and Save are pinned to the bottom of the panel, with a status that says
 * "Unsaved change" and why Save is off. Read-only on the server: the save is answered by the test, never stored.
 *
 * Read budget: reads are limited per person on this server, shared with workstation.spec.ts. So the checks below are
 * serial steps on ONE opened product per surface (a desktop window that is resized, a phone), not one page load each.
 */
test.describe('the edit bar', () => {
  test.describe.configure({ mode: 'serial' });
  const { ean } = PRODUCTS.routes;
  const box = async (locator: Locator) => (await locator.boundingBox())!;

  async function expectBarInViewport(page: Page, panel: Locator) {
    const bar = panel.getByTestId('edit-bar');
    await expect(bar).toBeVisible();
    // the scenario is real: the form is taller than the room it has, so Save would be below the fold without the bar
    const scroll = panel.getByTestId('evidence-scroll');
    await scroll.evaluate((node) => node.scrollTo(0, 0));
    expect(await scroll.evaluate((node) => node.scrollHeight > node.clientHeight), 'the form scrolls').toBe(true);
    const viewport = page.viewportSize()!;
    for (const name of ['Cancel', 'Save edit']) {
      const target = await box(bar.getByRole('button', { name }));
      expect([name, target.y >= 0, target.y + target.height <= viewport.height]).toEqual([name, true, true]);
    }
    // pinned: scrolling the form does not move it
    const before = await box(bar);
    await scroll.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    const after = await box(bar);
    expect(Math.abs(after.y - before.y)).toBeLessThan(1);
    expect(Math.abs(after.height - before.height)).toBeLessThan(1);
  }

  test.describe('on a desktop window, then the same page as a phone', () => {
    let page: Page;
    let panel: Locator;
    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        // a touch context, so the 44 px targets of a phone can be measured on the same page load (see the note below)
        hasTouch: true,
        isMobile: true,
        extraHTTPHeaders: { 'X-Dev-User': USERS.admin },
      });
      page = await context.newPage();
      await openProduct(page, ean);
      panel = await startEdit(page, 'storage');
      await expect(panel.getByRole('textbox', { name: 'New value' })).toBeVisible();
    });
    test.afterAll(async () => {
      await page.context().close();
    });

    test('Cancel and Save are in the window without scrolling, for a form taller than it (1280x720, then 1024x640)', async () => {
      await expectBarInViewport(page, panel);
      await page.setViewportSize({ width: 1024, height: 640 });
      await expectBarInViewport(page, panel);
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    test('the focused field is never under the bar', async () => {
      const field = panel.getByRole('textbox', { name: 'Excerpt that proves the value' });
      await field.focus();
      const bar = await box(panel.getByTestId('edit-bar'));
      const target = await box(field);
      expect(target.y + target.height).toBeLessThanOrEqual(bar.y + 1);
    });

    test('says "Unsaved change" once something is typed, and why Save is off until the edit can be saved', async () => {
      const status = panel.getByTestId('edit-bar-status');
      const save = panel.getByTestId('edit-bar').getByRole('button', { name: 'Save edit' });
      await expect(status).not.toContainText('Unsaved change');
      await expect(save).toBeDisabled();
      await panel.getByRole('textbox', { name: 'New value' }).fill('256 GB');
      await expect(status).toContainText('Unsaved change');
      await expect(status).toContainText('Add a source to save');
      await expect(save).toHaveAttribute('aria-describedby', await status.evaluate((node) => node.id));
      await panel.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
      await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(EVIDENCE.excerpt);
      await expect(status).toContainText('Add a reason to save');
      await panel.getByRole('textbox', { name: 'Reason' }).fill('The retailer page lists 256 GB.');
      await expect(save).toBeEnabled();
      await expect(status).toContainText('Unsaved change');
      await expect(status).not.toContainText('to save');
    });

    test('with the form changed: no accessibility violation of any impact, light and dark', async () => {
      const testInfo = test.info();
      // the theme is switched on the open page: colors fade for 150 ms, and axe must read the settled ones
      await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        expect((await scan(page, testInfo, `edit-bar-${scheme}`)).all, scheme).toEqual([]);
      }
      await page.emulateMedia({ colorScheme: 'light' });
    });

    test('while an edit is open Approve is demoted and says why: the edit bar is the one primary action', async () => {
      await expect(page.getByTestId('decision-approve')).toBeDisabled();
      await expect(page.getByTestId('decision-bar')).toContainText('Save or cancel the edit before approving');
    });

    test('Ctrl/Cmd+Enter saves from a field (the Approve key does not approve meanwhile)', async () => {
      const posts: string[] = [];
      const decisions: string[] = [];
      await page.route(/\/attribute-overrides/, (route) => {
        posts.push(route.request().method());
        return route.fulfill({ status: 201, json: {} });
      });
      page.on('request', (request) => {
        if (/\/review$/.test(request.url()) && request.method() === 'PUT') decisions.push(request.url());
      });
      // ready (filled by the status test): the chord saves
      await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).press('Control+Enter');
      await expect.poll(() => posts).toEqual(['POST']);
      await expect(panel.getByTestId('edit-bar')).toHaveCount(0);
      expect(decisions).toEqual([]);
      await expect(page.getByTestId('decision-bar')).not.toContainText('Save or cancel the edit');
    });

    test('Esc closes a clean editor; a changed one asks first, keeps what was typed until told to discard; the chord does nothing when not ready', async () => {
      await panel.getByRole('button', { name: 'Edit value' }).click();
      const value = panel.getByRole('textbox', { name: 'New value' });
      // not ready: the chord does nothing (no save, no approval)
      await value.press('Control+Enter');
      await expect(value).toBeVisible();
      await value.press('Escape');
      await expect(panel.getByTestId('edit-bar')).toHaveCount(0);

      await panel.getByRole('button', { name: 'Edit value' }).click();
      await value.fill('999 GB');
      await value.press('Escape');
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('Discard');
      await dialog.getByRole('button', { name: 'Keep editing' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(value).toHaveValue('999 GB');
      await expect(value).toBeFocused();
      await value.press('Escape');
      await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
      await expect(panel.getByTestId('edit-bar')).toHaveCount(0);
      await expect(panel.getByRole('textbox', { name: 'New value' })).toHaveCount(0);
    });

    /*
     * The same page, narrowed to a phone (the context is a touch one throughout, so the desktop steps also see 44 px
     * targets: the bar's compact mouse sizes are not measured here): the editor is closed now, and the product is not
     * loaded a second time (each load is about 19 of the 300 reads a minute this server allows one person).
     */
    test('on a phone the bar sits at the bottom of the sheet, with 44 px targets and the home-indicator room', async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await selectAttribute(page, 'storage');
      const sheet = page.getByTestId('evidence-drawer');
      const phonePanel = sheet.getByTestId('evidence-panel');
      await phonePanel.getByRole('button', { name: 'Edit value' }).click();
      await expectBarInViewport(page, phonePanel);
      const bar = phonePanel.getByTestId('edit-bar');
      for (const name of ['Cancel', 'Save edit']) {
        const target = await box(bar.getByRole('button', { name }));
        expect([name, Math.round(target.height) >= 44]).toEqual([name, true]);
      }
      expect(await bar.evaluate((node) => getComputedStyle(node).paddingBottom)).not.toBe('0px');
    });

    test('on a phone Esc cancels the edit first and never closes the sheet over a changed form', async () => {
      const sheet = page.getByTestId('evidence-drawer');
      const phonePanel = sheet.getByTestId('evidence-panel');
      const value = phonePanel.getByRole('textbox', { name: 'New value' });
      await value.fill('999 GB');
      await value.press('Escape');
      await page.getByRole('alertdialog').getByRole('button', { name: 'Keep editing' }).click();
      await expect(sheet).toBeVisible();
      await expect(value).toHaveValue('999 GB');
      await value.press('Escape');
      await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
      // the editor is gone and the sheet is still there, showing the value
      await expect(phonePanel.getByTestId('edit-bar')).toHaveCount(0);
      await expect(sheet).toBeVisible();
    });
  });
});
