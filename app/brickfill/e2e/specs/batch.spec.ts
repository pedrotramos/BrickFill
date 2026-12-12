import { expect, test, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { BATCH, chooseCategory, openBatchPage } from '../support/batch';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';
import { smallTargets } from '../support/touch-targets';

/**
 * Guarded batch approval, read only: who may see it, what it says about the category, the seeded blocked batch and the
 * sample mode of the workstation. Nothing here changes a product or a batch (the release flow is in
 * zz-batch-release.spec.ts, which runs last because it approves fixture phones other specs use).
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

function watchCsp(page: Page) {
  const messages: string[] = [];
  page.on('console', (message) => {
    if (/content security policy|violates the following/i.test(message.text())) messages.push(message.text());
  });
  return messages;
}

test.describe('who sees it', () => {
  test('a reviewer finds the entry on the queue and it opens the batch screen', async ({ page }) => {
    await page.goto('/review');
    await page.getByTestId('batch-entry-link').click();
    await expect(page).toHaveURL(/\/review\/batch$/);
    await waitForScreen(page, 'page-batch');
    await expect(page.getByRole('heading', { level: 1, name: 'Guarded batch approval' })).toBeVisible();
  });

  test.describe('a requester', () => {
    test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

    test('sees no entry on the queue, and an explanation (not the steps) on the batch address', async ({ page }) => {
      await page.goto('/review');
      await expect(page.getByTestId('page-review')).toBeVisible();
      await expect(page.getByTestId('batch-entry')).toHaveCount(0);
      await page.goto('/review/batch');
      await expect(page.getByTestId('batch-no-access')).toBeVisible();
      await expect(page.getByTestId('batch-no-access')).toContainText('REQUESTER');
      await expect(page.getByTestId('batch-draw')).toHaveCount(0);
      await expect(page.getByTestId('batch-release-button')).toHaveCount(0);
      expect((await scan(page, test.info(), 'batch-no-access')).rules).toEqual([]);
    });
  });
});

test.describe('step 1: who qualifies', () => {
  test('says the rule up front, then the count and why the others stay out', async ({ page }, testInfo) => {
    const csp = watchCsp(page);
    await openBatchPage(page);
    await expect(page.getByTestId('batch-rule')).toContainText('Every critical value was verified by a rule');
    await expect(page.getByTestId('batch-release-button')).toHaveCount(0);
    await expect(page.getByTestId('batch-lock')).toContainText('Locked until a sample is drawn and judged');

    await chooseCategory(page, BATCH.categoryName);
    await expect(page.getByTestId('batch-eligible-count')).toHaveText(/^\d+$/);
    const count = Number(await page.getByTestId('batch-eligible-count').innerText());
    expect(count).toBeGreaterThanOrEqual(30);
    // the reasons come with their numbers; the fixture has three phones whose critical value only a person accepted
    await expect(page.getByTestId('batch-reasons')).toBeVisible();
    await expect(page.getByTestId('batch-need-person')).toContainText('need a person');
    // the button already carries the exact number, still locked, and the sample size is the server's
    await expect(page.getByTestId('batch-release-button')).toHaveText(`Approve ${count} verified products`);
    await expect(page.getByTestId('batch-release-button')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('batch-draw')).toHaveText(/Draw a sample of \d+/);
    expect(csp).toEqual([]);
    expect(
      (await scan(page, testInfo, 'batch-step1')).serious + (await scan(page, testInfo, 'batch-step1')).critical
    ).toBe(0);
  });

  test('nothing in the whole screen offers to pick products or to approve everything', async ({ page }) => {
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    const text = (await page.getByTestId('page-batch').innerText()).toLowerCase();
    expect(text).not.toMatch(/approve all|approve everything|select all/);
  });
});

test.describe('the seeded batch: a sample with a defect blocks the release', () => {
  test('drawing resumes it, shows the defect and the lock, and the release dialog cannot open', async ({
    page,
  }, testInfo) => {
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await page.getByTestId('batch-draw').click();
    await expect(page.getByTestId('batch-sample-list')).toBeVisible();
    await expect(page.getByTestId('batch-sample-progress')).toHaveText(/\d+ of \d+ judged/);
    await expect(page.getByTestId('batch-over-limit')).toBeVisible();
    await expect(page.getByTestId('batch-defects')).toContainText('Defects 1 · allowed 0');
    await expect(page.getByTestId('batch-lock')).toContainText('Locked: the sample has 1 defects and 0 are allowed');
    await expect(page.getByTestId('batch-release-button')).toHaveAttribute('aria-disabled', 'true');
    // the locked button is aria-disabled, not removed: pressing it must do nothing
    await page.getByTestId('batch-release-button').click({ force: true });
    await expect(page.getByTestId('batch-confirm')).toHaveCount(0);
    // the address names the batch, so a reload resumes it
    await page.reload();
    await waitForScreen(page, 'page-batch');
    await expect(page.getByTestId('batch-over-limit')).toBeVisible();
    expect((await scan(page, testInfo, 'batch-blocked')).rules).toEqual([]);
  });

  test('a sample product opens in the workstation in sample mode: a banner, only Pass and Defect, nothing to edit', async ({
    page,
  }) => {
    const csp = watchCsp(page);
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await page.getByTestId('batch-draw').click();
    await page.getByTestId('batch-open-defect').click();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('sample-banner')).toContainText('Sample mode');
    await expect(page.getByTestId('sample-position')).toHaveText(/\d+ of \d+/);
    await expect(page.getByTestId('sample-pass')).toBeVisible();
    await expect(page.getByTestId('sample-defect')).toBeVisible();
    await expect(page.getByTestId('decision-approve')).toHaveCount(0);
    await expect(page.getByTestId('decision-reject')).toHaveCount(0);
    await expect(page.getByTestId('queue-bar')).toHaveCount(0);
    // Defect asks for one of the five reasons, as a rejection does
    await page.getByTestId('sample-defect').click();
    await expect(page.getByTestId('sample-defect-popover').getByRole('radio')).toHaveCount(5);
    await expect(page.getByTestId('sample-defect-confirm')).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.getByTestId('sample-back').click();
    await waitForScreen(page, 'page-batch');
    expect(csp).toEqual([]);
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('every control on the batch screen is a 44 x 44 target, and nothing overflows sideways', async ({
    page,
  }, testInfo) => {
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await page.getByTestId('batch-draw').click();
    await expect(page.getByTestId('batch-sample-list')).toBeVisible();
    expect(await smallTargets(page, 'main')).toEqual([]);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect((await scan(page, testInfo, 'batch-phone')).rules).toEqual([]);
  });

  test('sample mode on a phone: the verdict buttons stay reachable and are 44 x 44', async ({ page }) => {
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await page.getByTestId('batch-draw').click();
    await page.getByTestId('batch-open-defect').click();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('sample-pass')).toBeInViewport();
    expect(await smallTargets(page, '[data-testid="sample-decision"]')).toEqual([]);
    expect(await smallTargets(page, '[data-testid="sample-banner"]')).toEqual([]);
  });
});
