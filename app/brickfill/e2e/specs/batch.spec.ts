import { expect, test, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { BATCH, SEEDED_BATCH_ID, UNKNOWN_BATCH_ID, chooseCategory, countReads, openBatchPage } from '../support/batch';
import { PRODUCTS, USERS } from '../support/fixture';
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

test('access fails closed: while unknown, when the identity read fails, or when it is partial, nothing of the workflow shows', async ({
  page,
}, testInfo) => {
  const reads = countReads(page, testInfo);
  const batchCalls: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/review/batch')) batchCalls.push(request.url());
  });
  // 1. the identity read fails (HTTP 500): the batch address is closed, with a Retry, and no batch call is made
  await page.route('**/api/me', (route) =>
    route.fulfill({ status: 500, json: { code: 'ME_LOAD_FAILED', error: 'no' } })
  );
  await page.goto('/review/batch');
  await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'failed');
  await expect(page.getByTestId('batch-access-retry')).toBeVisible();
  for (const hidden of ['batch-draw', 'batch-release-button', 'batch-eligible', 'batch-sample']) {
    await expect(page.getByTestId(hidden)).toHaveCount(0);
  }
  // the queue shows no entry either
  await page.goto('/review');
  await expect(page.getByTestId('page-review')).toBeVisible();
  await expect(page.getByTestId('batch-entry')).toHaveCount(0);
  // 2. a partial answer (no capability list) is unknown, so closed as well
  await page.unroute('**/api/me');
  await page.route('**/api/me', (route) =>
    route.fulfill({
      json: { email: 'maria.reviewer@fixture.example', roles: ['REVIEWER'], setup: { batchEnabled: true } },
    })
  );
  await page.goto('/review/batch');
  await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'failed');
  expect(batchCalls).toEqual([]);
  // 3. Retry reads the identity again, and the workflow opens only now
  await page.unroute('**/api/me');
  await page.getByTestId('batch-access-retry').click();
  await expect(page.getByTestId('batch-eligible')).toBeVisible();
  reads.report();
});

for (const role of ['reviewer', 'admin'] as const) {
  test(`the workspace switch off closes it for a ${role} too, and an administrator is told where to turn it on`, async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS[role] } });
    const page = await context.newPage();
    const reads = countReads(page, testInfo);
    // the server's own answer, with the switch off
    await page.route('**/api/me', async (route) => {
      // read the body once and answer from plain values: handing the fetched response back after reading it can find
      // it already disposed ("Response has been disposed")
      const response = await route.fetch();
      const status = response.status();
      const body = (await response.json()) as { setup: Record<string, unknown> };
      await route.fulfill({ status, json: { ...body, setup: { ...body.setup, batchEnabled: false } } });
    });
    await page.goto('/review');
    await expect(page.getByTestId('page-review')).toBeVisible();
    await expect(page.getByTestId('batch-entry')).toHaveCount(0);
    await page.goto('/review/batch');
    await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'feature-off');
    await expect(page.getByTestId('batch-draw')).toHaveCount(0);
    if (role === 'admin') {
      await expect(page.getByTestId('batch-no-access')).toContainText('Rules');
      await expect(page.getByTestId('batch-open-rules')).toBeVisible();
    } else {
      await expect(page.getByTestId('batch-open-rules')).toHaveCount(0);
    }
    expect((await scan(page, testInfo, `batch-off-${role}`)).rules).toEqual([]);
    reads.report();
    await context.close();
  });
}

test('an admin with the switch on finds the entry and the screen', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  const page = await context.newPage();
  const reads = countReads(page, testInfo);
  await page.goto('/review');
  await expect(page.getByTestId('batch-entry-link')).toBeVisible();
  await page.goto('/review/batch');
  await expect(page.getByTestId('batch-eligible')).toBeVisible();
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

/*
 * The walks that read the most run as an administrator: the role may use the screen exactly as a reviewer does, and
 * the limiter gives each person a bucket of their own, so the other specs (all reviewers) never wait for these.
 */
test.describe('as an administrator', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('a ?batch= address that is not a sample says what it is: unknown, refused, failed, not in the sample', async ({
    browser,
    page,
  }, testInfo) => {
    const reads = countReads(page, testInfo);
    const noSampleControls = async () => {
      for (const hidden of ['sample-banner', 'sample-pass', 'sample-defect', 'decision-approve']) {
        await expect(page.getByTestId(hidden)).toHaveCount(0);
      }
    };
    const ean = PRODUCTS.conflict.ean;
    // an old, foreign or made-up batch
    await page.goto(`/review/${ean}?batch=${UNKNOWN_BATCH_ID}`);
    await expect(page.getByTestId('sample-problem')).toHaveAttribute('data-state', 'not-found');
    await expect(page.getByTestId('sample-problem-batch')).toHaveAttribute('href', '/review/batch');
    await noSampleControls();
    expect((await scan(page, testInfo, 'sample-not-found')).rules).toEqual([]);

    // a failed read: a message and Retry; once it works the sample opens (a product that is in the sample)
    let failing = true;
    await page.route(`**/api/review/batch/${SEEDED_BATCH_ID}`, (route) =>
      failing ? route.fulfill({ status: 500, json: { code: 'BATCH_FAILED', error: 'no' } }) : route.continue()
    );
    const sampleEan = '7900000000075';
    await page.goto(`/review/${sampleEan}?batch=${SEEDED_BATCH_ID}`);
    await expect(page.getByTestId('sample-problem')).toHaveAttribute('data-state', 'error');
    await noSampleControls();
    failing = false;
    await page.getByTestId('sample-problem-retry').click();
    await expect(page.getByTestId('sample-banner')).toBeVisible();
    await page.unroute(`**/api/review/batch/${SEEDED_BATCH_ID}`);

    // a product that is not part of the sample: the way to the next sample product, or to a normal review
    await page.goto(`/review/${ean}?batch=${SEEDED_BATCH_ID}`);
    await expect(page.getByTestId('sample-problem')).toHaveAttribute('data-state', 'not-in-sample');
    await noSampleControls();
    await expect(page.getByTestId('sample-problem-next')).toHaveAttribute('href', /\/review\/\d+\?batch=/);
    await page.getByTestId('sample-problem-normal').click();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('decision-bar')).toBeVisible();
    // a normal review: its own Approve, and none of the sample's controls
    for (const hidden of ['sample-banner', 'sample-pass', 'sample-defect']) {
      await expect(page.getByTestId(hidden)).toHaveCount(0);
    }

    // someone who may not use the batch cannot read it through this address either
    const requester = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });
    const other = await requester.newPage();
    await other.goto(`/review/${sampleEan}?batch=${SEEDED_BATCH_ID}`);
    await expect(other.getByTestId('sample-problem')).toHaveAttribute('data-state', 'unavailable');
    await expect(other.getByTestId('sample-banner')).toHaveCount(0);
    await requester.close();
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

      // the normal workstation's reject popover: five reasons and the suggest-a-rule checkbox are 44 x 44 too
      await page.goto(`/review/${PRODUCTS.conflict.ean}`);
      await waitForScreen(page, 'workstation');
      await page.getByTestId('decision-reject').click();
      await expect(page.getByTestId('reject-popover')).toBeVisible();
      await expect(page.getByTestId('reject-suggest-rule')).toBeVisible();
      expect(await touchTargetFailures(page, { root: '[data-testid="reject-popover"]' })).toEqual([]);
      reads.report();
    });
  });
});
