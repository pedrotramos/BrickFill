import { expect, test, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import {
  BATCH,
  chooseCategory,
  countReads,
  me,
  openBatchPage,
  passWithKey,
  setBatchSwitch,
  settled,
} from '../support/batch';
import { USERS } from '../support/fixture';
import { clearValues, waitForScreen } from '../support/review';

/**
 * The release flow, start to finish: a defect in the sample blocks the release; the product is corrected and a new
 * batch is drawn; the whole sample is judged with the keyboard; a product changes behind the page's back and the
 * release refuses with what changed (nothing is approved); the person confirms the new list and it is released.
 * It approves fixture phones of this server's database. The workstation specs have a server and database of their own
 * (playwright.config.ts), so they never see it; it still runs after the other specs of its project.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });
test.describe.configure({ mode: 'serial' });

/** Phones of the batch category that no other spec touches: one of them is changed behind the page's back. */
const BYSTANDERS = ['7900000000198', '7900000000204', '7900000000211', '7900000000228', '7900000000235'];

const sampleEans = async (page: Page) =>
  (await page
    .locator('[data-testid^="batch-sample-item-"]')
    .evaluateAll((items) =>
      items.map((item) => item.getAttribute('data-testid')!.replace('batch-sample-item-', ''))
    )) as string[];

test('a defect blocks the release; once corrected, a new batch is judged and released after a confirmation', async ({
  page,
  request,
  browser,
}, testInfo) => {
  const reads = countReads(page, testInfo);
  await openBatchPage(page);
  await chooseCategory(page, BATCH.categoryName);
  await page.getByTestId('batch-draw').click();
  await expect(page.getByTestId('batch-sample-list')).toBeVisible();

  // 1. a defect in the sample (the seeded batch has one; any other draw gets one here) locks the release
  if ((await page.getByTestId('batch-over-limit').count()) === 0) {
    await page.getByTestId('batch-open-next').click();
    await waitForScreen(page, 'workstation');
    // the keys only work once the product is open for judging
    await expect(page.getByTestId('sample-decision')).toBeVisible();
    await page.keyboard.press('r');
    await page.getByTestId('sample-reason-VALUE_CONTRADICTS_SOURCE').click();
    await page.getByTestId('sample-defect-confirm').click();
    await expect(page.getByTestId('sample-result-text')).toHaveText('Marked as a defect.');
    await page.getByTestId('sample-back').click();
    await waitForScreen(page, 'page-batch');
  }
  await expect(page.getByTestId('batch-over-limit')).toBeVisible();
  await expect(page.getByTestId('batch-lock')).toHaveAttribute('data-locked', 'true');
  const defectLink = await page.getByTestId('batch-open-defect').getAttribute('href');
  const defectEan = /\/review\/(\d+)\?/.exec(defectLink ?? '')?.[1];
  const cancelledId = /batch=([0-9a-f-]{36})/.exec(defectLink ?? '')?.[1];
  expect(defectEan).toBeTruthy();
  expect(cancelledId).toBeTruthy();

  // 2. the reviewer corrects the product (a value is cleared and goes back to "to check"), then cancels the batch
  await clearValues(request, defectEan!, 1);
  await page.getByTestId('batch-cancel').click();
  await expect(page.getByTestId('batch-cancel-dialog')).toBeVisible();
  await page.getByTestId('batch-cancel-confirm').click();
  await expect(page.getByTestId('batch-cancelled')).toBeVisible();
  await expect(page.getByTestId('batch-sample-list')).toHaveCount(0);
  await expect(page.getByTestId('batch-eligible-count')).toBeVisible();

  // 3. a new batch, drawn by the server: the corrected product is not in it, and nothing is judged yet
  await page.getByTestId('batch-draw').click();
  await expect(page.getByTestId('batch-sample-list')).toBeVisible();
  const sample = await sampleEans(page);
  expect(sample.length).toBeGreaterThanOrEqual(5);
  expect(sample).not.toContain(defectEan);
  await expect(page.getByTestId('batch-sample-progress')).toHaveText(`0 of ${sample.length} judged`);
  await expect(page.getByTestId('batch-lock')).toContainText(
    `Locked until you have judged the whole sample: ${sample.length} of ${sample.length} left.`
  );
  const size = Number(await page.getByTestId('batch-size').innerText());
  await expect(page.getByTestId('batch-release-button')).toHaveText(`Approve ${size} verified products`);

  // 4. the sample, product by product, by keyboard: A passes, Enter moves on, nothing advances by itself
  await page.getByTestId('batch-open-next').click();
  for (let judged = 1; judged <= sample.length; judged += 1) {
    await waitForScreen(page, 'workstation');
    await expect(page.getByTestId('sample-position')).toContainText(`of ${sample.length}`);
    await passWithKey(page);
    await expect(page.getByTestId('sample-banner-progress')).toContainText(`${judged} of ${sample.length} judged`);
    if (judged < sample.length) {
      await expect(page.getByTestId('sample-next')).toBeFocused();
      await page.keyboard.press('Enter');
    }
  }
  await expect(page.getByTestId('sample-finished')).toBeVisible();
  await page.getByTestId('sample-finish').click();
  await waitForScreen(page, 'page-batch');

  // 5. the lock is open and the button is filled, with the same exact number
  await expect(page.getByTestId('batch-lock')).toHaveAttribute('data-locked', 'false');
  await expect(page.getByTestId('batch-release-button')).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByTestId('batch-release-button')).toHaveText(`Approve ${size} verified products`);

  // 6. a product changes behind the page's back: the release recomputes, refuses and says what changed
  const bystander = BYSTANDERS.find((ean) => !sample.includes(ean));
  expect(bystander, 'a phone outside the sample to change').toBeTruthy();
  await clearValues(request, bystander!, 1);
  await page.getByTestId('batch-release-button').click();
  const dialog = page.getByTestId('batch-confirm');
  await expect(dialog).toBeVisible();
  // the confirmation restates the number, the rule, the sample and who is approving; it starts on Cancel
  await expect(dialog).toContainText(`Approve ${size} products?`);
  await expect(page.getByTestId('batch-confirm-facts')).toContainText('passed every automatic check');
  await expect(page.getByTestId('batch-confirm-facts')).toContainText(
    `${sample.length} of ${sample.length} judged · 0 defects (0 allowed)`
  );
  await expect(page.getByTestId('batch-confirm-facts')).toContainText('maria.reviewer@fixture.example');
  await expect(page.getByTestId('batch-confirm-cancel')).toBeFocused();
  await settled(page);
  expect((await scan(page, testInfo, 'batch-confirm')).rules).toEqual([]);
  await page.getByTestId('batch-confirm-approve').click();

  const changed = page.getByTestId('batch-changed');
  await expect(changed).toBeVisible();
  await expect(changed).toContainText('nothing was approved');
  await expect(changed).toContainText(`${size - 1} products are left`);
  await expect(page.getByTestId('batch-confirm')).toHaveCount(0);
  await expect(page.getByTestId('batch-released')).toHaveCount(0);
  await expect(page.getByTestId('batch-release-button')).toHaveText(`Approve ${size - 1} verified products`);

  // 7. the person confirms the new list, and only then is it released: all of it
  await page.getByTestId('batch-changed-review').click();
  await expect(page.getByTestId('batch-confirm')).toContainText(`Approve ${size - 1} products?`);
  const released = page.waitForResponse((r) => /\/release$/.test(r.url()) && r.request().method() === 'POST');
  await page.getByTestId('batch-confirm-approve').click();
  const answer = await released;
  expect(answer.status()).toBe(200);
  const outcome = (await answer.json()) as { approved: number; id: string };
  expect(outcome.approved).toBe(size - 1);
  await expect(page.getByTestId('batch-released-title')).toHaveText(`${size - 1} products approved`);
  await expect(page.getByTestId('batch-released')).toContainText('Nothing is published yet');
  await settled(page);
  expect((await scan(page, testInfo, 'batch-released')).rules).toEqual([]);

  // 8. coming back finds nothing half done
  await page.goto('/review/batch');
  await waitForScreen(page, 'page-batch');
  await expect(page.getByTestId('batch-released')).toHaveCount(0);
  await expect(page.getByTestId('batch-sample-list')).toHaveCount(0);

  // 9. the addresses of batches that are over say so, and offer nothing to judge: the cancelled one and the released one
  for (const id of [cancelledId!, outcome.id]) {
    await page.goto(`/review/${sample[0]}?batch=${id}`);
    await expect(page.getByTestId('sample-problem')).toHaveAttribute('data-state', 'closed');
    await expect(page.getByTestId('sample-pass')).toHaveCount(0);
    await expect(page.getByTestId('sample-banner')).toHaveCount(0);
  }

  // 10. the workspace switch off closes the batch for everyone, an administrator included, on the server too
  const admin = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  try {
    // the release is on the audit trail: an approval per product, each naming the batch, its rule and the sample judged
    const trail = await admin.request.get(`/api/audit?q=${encodeURIComponent(outcome.id)}`);
    expect(trail.status()).toBe(200);
    const { events } = (await trail.json()) as {
      events: { action: string; after: string | null; ruleId: string | null; sampleIds: string[] | null }[];
    };
    expect(events.length, 'the release wrote audit rows').toBeGreaterThan(0);
    for (const event of events) {
      expect([event.action, event.after]).toEqual(['REVIEW_UPDATED', 'APPROVED']);
      expect(event.ruleId).toContain(`batch:${outcome.id}`);
      expect([...(event.sampleIds ?? [])].sort()).toEqual([...sample].sort());
    }

    await setBatchSwitch(admin.request, false);
    await expect.poll(async () => (await me(admin.request)).setup.batchEnabled, { timeout: 20_000 }).toBe(false);
    for (const who of [admin.request, request]) {
      const refused = await who.get(`/api/review/batch/eligibility?category=${BATCH.categoryId}`);
      expect(refused.status()).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe('BATCH_DISABLED');
    }
    const adminPage = await admin.newPage();
    await adminPage.goto('/review/batch');
    await expect(adminPage.getByTestId('batch-no-access')).toHaveAttribute('data-reason', 'feature-off');
    await expect(adminPage.getByTestId('batch-open-rules')).toBeVisible();
  } finally {
    await setBatchSwitch(admin.request, true);
    await expect.poll(async () => (await me(admin.request)).setup.batchEnabled, { timeout: 20_000 }).toBe(true);
    await admin.close();
  }
  reads.report();
});
