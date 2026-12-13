import { expect, test, type Browser, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { openProduct, selectAttribute, waitForScreen } from '../support/review';

/**
 * The review's critical paths as a reviewer walks them (QA-2): a CRITICAL value cannot be edited without its own
 * evidence, and two tabs on one value never lose what the second person typed. Approve, reject with a reason and
 * evidence for a whole review are in smoke.spec.ts and workstation.spec.ts; each spec here has its own product.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

const EVIDENCE = {
  sourceUrl: 'https://shop.example.com/p/phone/storage',
  excerpt: 'Storage: 256 GB internal',
};

async function startEdit(page: Page, code: string) {
  await selectAttribute(page, code);
  const panel = page.getByTestId('evidence-panel');
  await panel.getByRole('button', { name: 'Edit value' }).click();
  return panel;
}

test.describe('a CRITICAL value', () => {
  test('is marked, cannot be saved without a source and an excerpt, and is saved with both', async ({
    page,
    request,
  }) => {
    const { ean } = PRODUCTS.critical;
    await openProduct(page, ean);
    const bundle = (await (await request.get(`/api/products/${ean}/review`)).json()) as {
      attributes: { code: string; criticality: string }[];
    };
    expect(bundle.attributes.find((attribute) => attribute.code === 'storage')?.criticality).toBe('CRITICAL');

    const panel = await startEdit(page, 'storage');
    await expect(panel.locator('[data-criticality=CRITICAL]')).toBeVisible();
    // the value and the reason alone are not enough: the button stays off and says what is missing
    // the editor's last button: its label says what is missing until the edit can be saved
    const save = panel.locator('[data-criticality]').getByRole('button').last();
    await panel.getByRole('textbox', { name: 'New value' }).fill('256 GB');
    await panel.getByRole('textbox', { name: 'Reason' }).fill('The retailer page lists 256 GB.');
    await expect(save).toBeDisabled();
    await panel.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
    await expect(save).toBeDisabled();
    await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(EVIDENCE.excerpt);
    await expect(save).toBeEnabled();
    await expect(save).toHaveText('Save edit');

    const saved = page.waitForResponse(
      (response) => response.url().includes('/attribute-overrides') && response.request().method() === 'POST'
    );
    await save.click();
    const response = await saved;
    expect(response.status()).toBe(201);
    // what was typed is what is sent...
    expect(response.request().postDataJSON()).toMatchObject({
      attributeCode: 'storage',
      value: '256 GB',
      evidence: { sourceUrl: EVIDENCE.sourceUrl, excerpt: EVIDENCE.excerpt },
    });
    // ...and what the server kept is that evidence, tied to the edit it supports
    const state = (await (await request.get(`/api/products/${ean}/review-state`)).json()) as {
      overrides: { id: string; attribute_code: string; value: string }[];
      evidence: { override_id: string; attribute_code: string; source_url: string | null; excerpt: string | null }[];
    };
    const override = state.overrides.find((item) => item.attribute_code === 'storage');
    expect(override?.value).toBe('256 GB');
    const kept = state.evidence.filter((item) => item.override_id === override?.id);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      attribute_code: 'storage',
      source_url: EVIDENCE.sourceUrl,
      excerpt: EVIDENCE.excerpt,
    });
    // the value moves to "Checked" once the page has read the edit back
    await expect(page.getByTestId('group-toggle-checked')).toBeVisible();
    await selectAttribute(page, 'storage');
    await expect(page.getByTestId('attribute-value-storage')).toHaveText('256 GB');
    const after = (await (await request.get(`/api/products/${ean}/review`)).json()) as {
      attributes: { code: string; edited: boolean }[];
    };
    expect(after.attributes.find((attribute) => attribute.code === 'storage')?.edited).toBe(true);
  });
});

test.describe('two tabs on one product', () => {
  /** Two tabs on a product; the second starts a rejection and types why; the first then moves the product on. */
  async function staleRejection(browser: Browser, ean: string, note: string) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
    const first = await context.newPage();
    const second = await context.newPage();
    await openProduct(first, ean);
    await openProduct(second, ean);
    await second.getByTestId('decision-reject').click();
    await second.getByRole('radio', { name: 'Other' }).click();
    await second.getByTestId('reject-note').fill(note);
    await editStorage(first, '128 GB');

    const refused = second.waitForResponse(
      (response) => /\/review$/.test(response.url()) && response.request().method() === 'PUT'
    );
    await second.getByTestId('reject-confirm').click();
    expect((await refused).status()).toBe(409);
    await expect(second.getByTestId('conflict-dialog')).toBeVisible();
    await expect(second.getByTestId('conflict-dialog')).toContainText(/storage/i);
    const stored = () =>
      second.evaluate((key) => window.sessionStorage.getItem(key), `brickfill.draft.review:${ean}:reject`);
    return { context, second, stored };
  }

  test('a refused rejection (409) keeps what the second tab typed: through Cancel and through a reload', async ({
    browser,
  }) => {
    const note = 'This is a case, not the phone';
    const { context, second, stored } = await staleRejection(browser, PRODUCTS.draft.ean, note);
    try {
      // Cancel changes nothing, and the typed text is in the browser's draft for this product
      await second.getByTestId('conflict-cancel').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
      expect(await stored()).toContain(note);

      // a reload reads the new state and the popover comes back with the text
      await second.reload();
      await expect(second.getByTestId('workstation')).toBeVisible();
      await second.getByTestId('decision-reject').click();
      await expect(second.getByTestId('reject-note')).toHaveValue(note);

      // on the new state the same words are accepted, and the draft is gone once saved
      await second.getByRole('radio', { name: 'Other' }).click();
      const saved = second.waitForResponse(
        (response) => /\/review$/.test(response.url()) && response.request().method() === 'PUT'
      );
      await second.getByTestId('reject-confirm').click();
      const response = await saved;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toMatchObject({ status: 'REJECTED', notes: note });
      await expect.poll(stored).toBeNull();
    } finally {
      await context.close();
    }
  });

  test('"Keep mine" brings the typed rejection back in its popover, and saving it sends the same words', async ({
    browser,
  }) => {
    const note = 'Wrong product: this is a charger';
    const { context, second, stored } = await staleRejection(browser, PRODUCTS.keepMine.ean, note);
    try {
      await second.getByTestId('conflict-keep-mine').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
      // the popover is open with the text, on the page as it is now
      await expect(second.getByTestId('reject-note')).toHaveValue(note);
      expect(await stored()).toContain(note);
      const saved = second.waitForResponse(
        (response) => /\/review$/.test(response.url()) && response.request().method() === 'PUT'
      );
      await second.getByTestId('reject-confirm').click();
      const response = await saved;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toMatchObject({ status: 'REJECTED', notes: note });
      await expect.poll(stored).toBeNull();
    } finally {
      await context.close();
    }
  });
});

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

  test('"Keep mine" leaves the typed edit in the editor, and saving it sends the same words', async ({ browser }) => {
    const { context, second, panel, stored } = await staleEdit(browser, PRODUCTS.editKeepMine.ean);
    try {
      await second.getByTestId('conflict-keep-mine').click();
      await expect(second.getByTestId('conflict-dialog')).toBeHidden();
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

  test('"Keep mine" saved while the page is still refreshing is based on the conflict\'s event, not the stale one', async ({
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

/** Edits Storage of the open product with the evidence the CRITICAL class asks for. */
async function editStorage(page: Page, value: string) {
  const panel = await startEdit(page, 'storage');
  await panel.getByRole('textbox', { name: 'New value' }).fill(value);
  await panel.getByRole('textbox', { name: 'Reason' }).fill('The retailer page lists it.');
  await panel.getByRole('textbox', { name: 'Source URL' }).fill(EVIDENCE.sourceUrl);
  await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(`Storage: ${value} internal`);
  const saved = page.waitForResponse(
    (response) => response.url().includes('/attribute-overrides') && response.request().method() === 'POST'
  );
  await panel.getByRole('button', { name: 'Save edit' }).click();
  expect((await saved).status()).toBe(201);
}
