import { expect, test } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { approve, clearValues, openProduct, selectAttribute, waitForScreen } from '../support/review';

/**
 * The review workstation (FE-4): "To check" first, the keyboard path, Approve with visible blockers, reject with a
 * reason, the result row with Undo and no auto-advance, the reopened banner, resume after a reload, the evidence sheet
 * below 1024px and the read-ahead of the next product. Each test has its own fixture product.
 */

// The server limits reads per person (300 a minute) and a product opens with about sixteen. Decisions are made as the
// admin; the tests that only look run as the requester, so no one person's budget decides the outcome of the suite.

test.describe('decisions', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('"To check" comes first with its count, and "Verified by rule" starts collapsed', async ({ page, request }) => {
    const { ean } = PRODUCTS.keyboard;
    await clearValues(request, ean, 2);
    await openProduct(page, ean);
    await expect(page.getByTestId('group-toCheck').getByRole('heading')).toContainText('To check');
    await expect(page.getByTestId('group-toCheck').getByRole('heading')).toContainText('2');
    await expect(page.getByTestId('group-toCheck').locator('li')).toHaveCount(2);
    const verified = page.getByTestId('group-toggle-verified');
    await expect(verified).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#attribute-group-verified')).toHaveCount(0);
    await verified.click();
    await expect(page.locator('#attribute-group-verified')).toBeVisible();
  });

  test('the keyboard path: K J A C I V [ ] and Ctrl/Cmd+Enter, with no auto-advance', async ({ page }) => {
    const { ean } = PRODUCTS.keyboard;
    await openProduct(page, ean);
    const rows = page.getByTestId('group-toCheck').locator('li button');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toHaveAttribute('aria-current', 'true');
    await page.keyboard.press('k');
    await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');
    await page.keyboard.press('j');
    await expect(rows.first()).toHaveAttribute('aria-current', 'true');

    // A accepts the value and opens the next one to check
    const accepted = page.waitForResponse((r) => r.url().includes('/check') && r.request().method() === 'PUT');
    await page.keyboard.press('a');
    expect((await accepted).status()).toBe(200);
    await expect(page.getByTestId('group-toCheck').locator('li')).toHaveCount(1);
    await expect(page.getByTestId('group-toCheck').locator('li button').first()).toHaveAttribute(
      'aria-current',
      'true'
    );

    // C compares with the published version, I and V switch the step
    await page.keyboard.press('c');
    await expect(page.getByTestId('published-compare')).toBeVisible();
    await page.keyboard.press('c');
    await expect(page.getByTestId('published-compare')).toBeHidden();
    await page.keyboard.press('i');
    await expect(page.getByTestId('step-images')).toHaveAttribute('data-state', 'active');
    await page.keyboard.press('v');
    await expect(page.getByTestId('step-content')).toHaveAttribute('data-state', 'active');

    // ] goes to the next product of the queue, [ comes back
    const position = await page.getByTestId('queue-position').innerText();
    await page.keyboard.press(']');
    await expect(page).not.toHaveURL(new RegExp(`/review/${ean}`));
    await expect(page.getByTestId('queue-position')).not.toHaveText(position);
    await expect(page.getByTestId('decision-bar')).toBeVisible();
    await page.keyboard.press('[');
    await expect(page).toHaveURL(new RegExp(`/review/${ean}`));
  });

  test('Approve is disabled while blockers exist; each blocker jumps to its value', async ({ page }) => {
    const { ean } = PRODUCTS.editAndApprove;
    await page.route(`**/api/products/${ean}/review`, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = (await response.json()) as { blockers: unknown[] };
      body.blockers = [
        {
          code: 'ATTRIBUTE_TO_CHECK',
          target: { kind: 'attribute', key: 'connection' },
          messageCode: 'blockers.ATTRIBUTE_TO_CHECK',
          params: { attribute: 'connection' },
        },
        {
          code: 'IMAGES_BELOW_MINIMUM',
          target: { kind: 'images', key: 'set' },
          messageCode: 'blockers.IMAGES_BELOW_MINIMUM',
          params: { selected: 1, minimum: 3 },
        },
      ];
      return route.fulfill({ response, json: body });
    });
    let decisions = 0;
    page.on('request', (r) => {
      if (r.method() === 'PUT' && /\/review$/.test(r.url())) decisions += 1;
    });
    await openProduct(page, ean);
    await expect(page.getByTestId('decision-approve')).toBeDisabled();
    await expect(page.getByTestId('decision-blockers-count')).toContainText('2');
    await expect(page.getByTestId('blocker-IMAGES_BELOW_MINIMUM')).toContainText('1 of 3');
    // the key does nothing while it is blocked
    await page.keyboard.press('ControlOrMeta+Enter');
    expect(decisions).toBe(0);

    await page.getByTestId('blocker-ATTRIBUTE_TO_CHECK').click();
    await expect(page.getByTestId('attribute-row-connection')).toHaveAttribute('aria-current', 'true');
    await page.getByTestId('blocker-IMAGES_BELOW_MINIMUM').click();
    await expect(page.getByTestId('step-images')).toHaveAttribute('data-state', 'active');
  });

  test('reject needs one of five reasons (a note for Other), can suggest a rule, and can be undone', async ({
    page,
  }) => {
    const { ean } = PRODUCTS.reject;
    await openProduct(page, ean);
    await page.getByTestId('decision-reject').click();
    await expect(page.getByRole('radio')).toHaveCount(5);
    await expect(page.getByTestId('reject-confirm')).toBeDisabled();
    await page.getByRole('radio', { name: 'Other' }).click();
    await expect(page.getByTestId('reject-confirm')).toBeDisabled();
    await page.getByTestId('reject-note').fill('Not this model');
    await expect(page.getByTestId('reject-confirm')).toBeEnabled();
    await page.getByRole('radio', { name: 'Wrong variant' }).click();
    await page.getByTestId('reject-suggest-rule').click();
    const saved = page.waitForResponse((r) => /\/review$/.test(r.url()) && r.request().method() === 'PUT');
    await page.getByTestId('reject-confirm').click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      status: 'REJECTED',
      reasonCode: 'WRONG_VARIANT',
      suggestRule: { scope: 'SUBCATEGORY' },
    });
    await expect(page.getByTestId('decision-result')).toContainText('Rejected');

    const undone = page.waitForResponse((r) => /\/review$/.test(r.url()) && r.request().method() === 'PUT');
    await page.getByTestId('decision-undo').click();
    expect((await undone).status()).toBe(200);
    await expect(page.getByTestId('decision-result')).toBeHidden();
  });

  test('after a decision: the result row, focus on Next, a 10 second Undo, and nothing advances by itself', async ({
    page,
  }) => {
    const { ean } = PRODUCTS.result;
    await openProduct(page, ean);
    const response = await approve(page);
    expect(response.status()).toBe(200);
    await expect(page.getByTestId('decision-result-text')).toContainText('Approved');
    await expect(page.getByTestId('decision-next')).toBeFocused();
    const seconds = Number((await page.getByTestId('decision-undo-seconds').innerText()).replace('s', ''));
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(10);
    // nothing advances by itself: the Undo clock ticks down and the page is still on the same product
    await expect(page.getByTestId('decision-undo-seconds')).not.toHaveText(`${seconds}s`);
    await expect(page).toHaveURL(new RegExp(`/review/${ean}`));
    await page.getByTestId('decision-next').click();
    await expect(page).not.toHaveURL(new RegExp(`/review/${ean}`));
  });
});

test.describe('looking', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

  test('a reopened product says so, keeps the published version in view and compares with it', async ({ page }) => {
    await openProduct(page, PRODUCTS.reopened.ean);
    await expect(page.getByTestId('reopened-banner')).toContainText('published version is still live');
    await page.getByTestId('reopened-compare').click();
    await expect(page.getByTestId('published-compare')).toBeVisible();
  });

  test('the queue position survives a reload (resume)', async ({ page }) => {
    await openProduct(page, PRODUCTS.keyboard.ean);
    const before = await page.getByTestId('queue-position').innerText();
    await page.reload();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('queue-position')).toHaveText(before);
  });

  test('below 1024px the evidence opens as a bottom sheet', async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await openProduct(page, PRODUCTS.reopened.ean);
    await expect(page.getByTestId('evidence-pane')).toHaveCount(0);
    await selectAttribute(page, 'color');
    // the sheet slides in: it is there when it says it is open, and the panel it carries is the value that was picked
    const drawer = page.getByTestId('evidence-drawer');
    await expect(drawer).toHaveAttribute('data-state', 'open');
    await expect(drawer.getByTestId('evidence-panel')).toBeVisible();
    await expect(drawer.getByTestId('evidence-panel').getByRole('heading', { level: 2, name: 'Color' })).toBeVisible();
  });

  test('the evidence sheet is labelled by its title and has exactly one h2 for the attribute', async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await openProduct(page, PRODUCTS.reopened.ean);
    await selectAttribute(page, 'color');
    const drawer = page.getByTestId('evidence-drawer');
    await expect(drawer).toHaveAttribute('data-state', 'open');
    // one heading per name (a screen reader's heading list must not say "Color" twice), and the dialog keeps its name
    await expect(drawer.getByRole('heading', { level: 2, name: 'Color' })).toHaveCount(1);
    await expect(page.getByRole('dialog', { name: 'Color' })).toBeVisible();
  });

  test('the next product is read ahead after a second', async ({ page }) => {
    const { ean } = PRODUCTS.keyboard;
    const ahead: string[] = [];
    page.on('request', (r) => {
      const match = /\/api\/products\/(\d+)\/review$/.exec(r.url());
      if (match && match[1] !== ean && r.method() === 'GET') ahead.push(match[1]!);
    });
    await openProduct(page, ean);
    await expect.poll(() => ahead.length, { timeout: 6_000 }).toBeGreaterThan(0);
  });

  test('the review index starts the queue at its first product', async ({ page }) => {
    await page.goto('/review');
    await expect(page.getByTestId('review-start')).toBeEnabled();
    await page.getByTestId('review-start').click();
    await expect(page).toHaveURL(/\/review\/\d+/);
    await expect(page.getByTestId('queue-position')).toContainText('Queue 1 of');
  });

  test('a product that was never enriched says so instead of "not found"', async ({ page, request }) => {
    const list = await request.get('/api/catalog/products?tab=not_enriched&limit=100');
    const { rows } = (await list.json()) as {
      rows: { ean: string; workflow: { flags: { previouslyEnriched: boolean } } }[];
    };
    // one that never had a result (a failed earlier run still has something to look at)
    const never = rows.find((row) => !row.workflow.flags.previouslyEnriched);
    expect(never).toBeDefined();
    await page.goto(`/review/${never!.ean}`);
    await waitForScreen(page, 'workstation-not-enriched');
    await expect(page.getByTestId('workstation-not-enriched')).toContainText('has not been enriched');
  });
});
