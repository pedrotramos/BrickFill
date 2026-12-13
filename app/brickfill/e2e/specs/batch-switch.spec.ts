import { expect, test, type Page } from '@playwright/test';
import { BATCH, chooseCategory, countReads, me, openBatchPage, setBatchSwitch } from '../support/batch';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';

/**
 * The workspace switch changes under pages that are already open, in both directions. A page learns it when the window
 * regains focus, when the tab becomes visible, every 60 seconds while visible, and at once when a batch call is refused.
 * The admin flips the switch in a second browser context; every wait is on what the page or the server says.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

/** What a person does when they come back to the tab. */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

/**
 * Comes back to the tab until the page shows `testId` (or no longer shows it). Two returns within two seconds count as
 * one read of access (a burst), so a return right after a read may find the old answer: the person comes back again.
 */
const comeBackUntil = (page: Page, testId: string, shown: boolean) =>
  expect
    .poll(
      async () => {
        await comeBack(page);
        return page.getByTestId(testId).count();
      },
      { timeout: 20_000 }
    )
    .toBe(shown ? 1 : 0);

test('an open batch screen and an open queue follow the switch off and on, for a reviewer', async ({
  browser,
  page,
}, testInfo) => {
  const reads = countReads(page, testInfo);
  const admin = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  const queue = await browser.newPage({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });
  const batchEnabled = (value: boolean) =>
    expect.poll(async () => (await me(admin.request)).setup.batchEnabled, { timeout: 20_000 }).toBe(value);
  try {
    // both pages open with the switch on
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await page.goto('/review/batch');
    await expect(page.getByTestId('batch-eligible')).toBeVisible();
    await queue.goto('/review');
    await expect(queue.getByTestId('batch-entry-link')).toBeVisible();

    // on -> off: back on the tab, the workflow and the entry are gone, and an admin is not needed to say why
    await setBatchSwitch(admin.request, false);
    await batchEnabled(false);
    await comeBackUntil(page, 'batch-eligible', false);
    await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'feature-off');
    await comeBackUntil(queue, 'batch-entry', false);

    // off -> on: the same pages, never reloaded, mount the workflow and show the entry
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await comeBackUntil(page, 'batch-eligible', true);
    await comeBackUntil(queue, 'batch-entry', true);

    // a refused call is heard at once: the switch goes off, and the next thing the person does closes the screen
    await setBatchSwitch(admin.request, false);
    await batchEnabled(false);
    await page.locator('#batch-category').click();
    await page.getByRole('option', { name: BATCH.categoryName }).click();
    await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'feature-off');
  } finally {
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await queue.close();
    await admin.close();
  }
  reads.report();
});

test('an open sample workstation follows the switch: the decision bar goes when it turns off and comes back when it turns on, with its draft, which leaving the page drops', async ({
  browser,
  page,
}, testInfo) => {
  const reads = countReads(page, testInfo);
  const admin = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  const batchEnabled = (value: boolean) =>
    expect.poll(async () => (await me(admin.request)).setup.batchEnabled, { timeout: 20_000 }).toBe(value);
  try {
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    // a product of the sample, open in the review workstation in sample mode
    await openBatchPage(page);
    await chooseCategory(page, BATCH.categoryName);
    await page.getByTestId('batch-draw').click();
    await page.getByTestId('batch-open-defect').click();
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('sample-decision')).toHaveCount(1);
    const address = page.url();
    // a defect half written when the switch goes: a reason that needs a note, and the note
    const note = 'The colour in the title does not match the photos';
    await page.getByTestId('sample-defect').click();
    await page.getByTestId('sample-reason-OTHER').click();
    await page.getByTestId('sample-note').fill(note);
    await expect(page.getByTestId('sample-reason-OTHER')).toHaveAttribute('aria-checked', 'true');

    // on -> off: back on the tab, sample mode is over: no banner, no Pass or Defect, and it says why
    await setBatchSwitch(admin.request, false);
    await batchEnabled(false);
    await comeBackUntil(page, 'sample-decision', false);
    await expect(page.getByTestId('sample-banner')).toHaveCount(0);
    await expect(page.getByTestId('sample-pass')).toHaveCount(0);
    await expect(page.getByTestId('sample-problem')).toHaveAttribute('data-state', 'unavailable');

    // off -> on: the same page, never reloaded, is the sample again
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await comeBackUntil(page, 'sample-decision', true);
    expect(page.url()).toBe(address);
    await expect(page.getByTestId('sample-banner')).toBeVisible();
    // and the defect is where it was left: the same reason chosen, the same note
    await page.getByTestId('sample-defect').click();
    await expect(page.getByTestId('sample-reason-OTHER')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('sample-note')).toHaveValue(note);
    await expect(page.getByTestId('sample-defect-confirm')).toBeEnabled();
    // left unsaved, the person leaves for the batch page and comes back with the browser's Back: a new visit, empty
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sample-defect-popover')).toHaveCount(0);
    await page.getByTestId('sample-back').click();
    await waitForScreen(page, 'page-batch');
    await page.goBack();
    await waitForScreen(page, 'workstation');
    expect(page.url()).toBe(address);
    await page.getByTestId('sample-defect').click();
    await expect(page.getByTestId('sample-reason-OTHER')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('sample-defect-popover').getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(page.getByTestId('sample-note')).toHaveValue('');
    await page.keyboard.press('Escape');
  } finally {
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await admin.close();
  }
  reads.report();
});

test('a screen left open follows the switch by itself, every 60 seconds while it is visible', async ({
  browser,
  page,
}, testInfo) => {
  const reads = countReads(page, testInfo);
  const admin = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  const batchEnabled = (value: boolean) =>
    expect.poll(async () => (await me(admin.request)).setup.batchEnabled, { timeout: 20_000 }).toBe(value);
  try {
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await page.clock.install();
    await page.goto('/review/batch');
    await waitForScreen(page, 'page-batch');
    await expect(page.getByTestId('batch-eligible')).toBeVisible();
    await setBatchSwitch(admin.request, false);
    await batchEnabled(false);
    // under a minute: nothing yet. A minute: the page has read access again
    await page.clock.fastForward(59_000);
    await expect(page.getByTestId('batch-eligible')).toBeVisible();
    await page.clock.fastForward(2_000);
    await expect(page.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'feature-off');
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await page.clock.fastForward(61_000);
    await expect(page.getByTestId('batch-eligible')).toBeVisible();
  } finally {
    await setBatchSwitch(admin.request, true);
    await batchEnabled(true);
    await admin.close();
  }
  reads.report();
});
