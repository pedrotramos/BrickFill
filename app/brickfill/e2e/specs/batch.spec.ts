import { expect, test, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { BATCH, chooseCategory, countReads, openBatchPage } from '../support/batch';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';
import { fadingControls, touchTargetFailures } from '../support/touch';

/**
 * Guarded batch approval, read only: who may see it, what it says about the category, the seeded blocked batch and the
 * sample mode of the workstation. Nothing here changes a product or a batch (the release flow is in
 * zz-batch-release.spec.ts, which runs last because it approves fixture phones other specs use). Every test is one
 * walk through several screens, not one page load per assertion: reads share a bucket of 300 a minute per address.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

function watchCsp(page: Page) {
  const messages: string[] = [];
  page.on('console', (message) => {
    if (/content security policy|violates the following/i.test(message.text())) messages.push(message.text());
  });
  return messages;
}

test('a requester sees no entry on the queue, and an explanation (not the steps) on the batch address', async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });
  const page = await context.newPage();
  const reads = countReads(page, testInfo);
  await page.goto('/review');
  await expect(page.getByTestId('page-review')).toBeVisible();
  await expect(page.getByTestId('batch-entry')).toHaveCount(0);
  await page.goto('/review/batch');
  await expect(page.getByTestId('batch-no-access')).toContainText('REQUESTER');
  await expect(page.getByTestId('batch-draw')).toHaveCount(0);
  await expect(page.getByTestId('batch-release-button')).toHaveCount(0);
  expect((await scan(page, testInfo, 'batch-no-access')).rules).toEqual([]);
  reads.report();
  await context.close();
});

test('a reviewer finds the entry, reads the rule, the count and the reasons, and nothing offers to pick products', async ({
  page,
}, testInfo) => {
  const csp = watchCsp(page);
  const reads = countReads(page, testInfo);
  await page.goto('/review');
  await page.getByTestId('batch-entry-link').click();
  await waitForScreen(page, 'page-batch');
  await expect(page.getByRole('heading', { level: 1, name: 'Guarded batch approval' })).toBeVisible();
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
  // no way to pick products, and no way to approve everything
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  expect((await page.getByTestId('page-batch').innerText()).toLowerCase()).not.toMatch(
    /approve all|approve everything|select all/
  );
  expect(await fadingControls(page)).toEqual([]);
  expect((await scan(page, testInfo, 'batch-step1')).rules).toEqual([]);
  expect(csp).toEqual([]);
  reads.report();
});

test('the seeded batch: a defect in the sample blocks the release, and its product opens in sample mode', async ({
  page,
}, testInfo) => {
  const csp = watchCsp(page);
  const reads = countReads(page, testInfo);
  await openBatchPage(page);
  await chooseCategory(page, BATCH.categoryName);
  await page.getByTestId('batch-draw').click();
  await expect(page.getByTestId('batch-sample-list')).toBeVisible();
  await expect(page.getByTestId('batch-sample-progress')).toHaveText(/\d+ of \d+ judged/);
  await expect(page.getByTestId('batch-over-limit')).toBeVisible();
  await expect(page.getByTestId('batch-defects')).toContainText('Defects 1 · allowed 0');
  await expect(page.getByTestId('batch-lock')).toContainText('Locked: the sample has 1 defect and 0 are allowed');
  await expect(page.getByTestId('batch-release-button')).toHaveAttribute('aria-disabled', 'true');
  // the locked button is aria-disabled, not removed: pressing it must do nothing
  await page.getByTestId('batch-release-button').click({ force: true });
  await expect(page.getByTestId('batch-confirm')).toHaveCount(0);
  expect((await scan(page, testInfo, 'batch-blocked')).rules).toEqual([]);

  // the product with the defect, judged in the one review workstation: a banner, only Pass and Defect, nothing to edit
  await page.getByTestId('batch-open-defect').click();
  await waitForScreen(page, 'workstation');
  await expect(page.getByTestId('sample-banner')).toContainText('Sample mode');
  await expect(page.getByTestId('sample-position')).toHaveText(/\d+ of \d+/);
  await expect(page.getByTestId('sample-pass')).toBeVisible();
  await expect(page.getByTestId('sample-defect')).toBeVisible();
  await expect(page.getByTestId('decision-approve')).toHaveCount(0);
  await expect(page.getByTestId('decision-reject')).toHaveCount(0);
  await expect(page.getByTestId('queue-bar')).toHaveCount(0);
  expect(await fadingControls(page)).toEqual([]);
  // Defect asks for one of the five reasons, as a rejection does
  await page.getByTestId('sample-defect').click();
  await expect(page.getByTestId('sample-defect-popover').getByRole('radio')).toHaveCount(5);
  await expect(page.getByTestId('sample-defect-confirm')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByTestId('sample-back').click();
  await waitForScreen(page, 'page-batch');
  // the address names the batch, so the screen resumes it
  await expect(page.getByTestId('batch-over-limit')).toBeVisible();
  expect(csp).toEqual([]);
  reads.report();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('every interactive element of the batch screen and of sample mode has a 44 x 44 touch target', async ({
    page,
  }, testInfo) => {
    const reads = countReads(page, testInfo);
    await openBatchPage(page);
    // before a category: the empty screen
    expect(await touchTargetFailures(page)).toEqual([]);
    await chooseCategory(page, BATCH.categoryName);
    expect(await touchTargetFailures(page)).toEqual([]);
    await page.getByTestId('batch-draw').click();
    await expect(page.getByTestId('batch-sample-list')).toBeVisible();
    expect(await touchTargetFailures(page)).toEqual([]);
    expect(await fadingControls(page)).toEqual([]);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect((await scan(page, testInfo, 'batch-phone')).rules).toEqual([]);

    // sample mode, and its open popover
    await page.getByTestId('batch-open-defect').click();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('sample-pass')).toBeInViewport();
    expect(await touchTargetFailures(page)).toEqual([]);
    expect(await fadingControls(page)).toEqual([]);
    await page.getByTestId('sample-defect').click();
    await expect(page.getByTestId('sample-defect-popover')).toBeVisible();
    expect(await touchTargetFailures(page, { root: '[data-testid="sample-defect-popover"]' })).toEqual([]);
    reads.report();
  });
});
