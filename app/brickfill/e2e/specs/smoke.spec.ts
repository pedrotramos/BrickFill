import { expect, test, type Browser } from '@playwright/test';
import { scan } from '../support/a11y';
import { PRODUCTS, USERS } from '../support/fixture';
import { COLOR, approve, editAttributeWithEvidence, openProduct, selectAttribute } from '../support/review';

/**
 * Smoke test of the review path (design §11 QA-1), now on the workstation (FE-4): open a product, edit a value with
 * evidence, approve, and the 409 of two sessions. It asserts outcomes (the HTTP result and the stored state), not layout.
 */

interface ReviewState {
  review: { status: string } | null;
  overrides: { attribute_code: string; value: string }[];
  lastEventId: string | null;
}

async function reviewState(request: import('@playwright/test').APIRequestContext, ean: string): Promise<ReviewState> {
  const response = await request.get(`/api/products/${ean}/review-state`);
  expect(response.status()).toBe(200);
  return (await response.json()) as ReviewState;
}

async function sessionAs(browser: Browser, user: string) {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': user } });
  return { context, page: await context.newPage() };
}

test('open a product: the workstation shows its title, the two steps and the decision', async ({ page }, testInfo) => {
  await openProduct(page, PRODUCTS.editAndApprove.ean);
  await expect(page.getByRole('heading', { level: 1, name: PRODUCTS.editAndApprove.title })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Content' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Images' })).toBeVisible();
  await expect(page.getByTestId('decision-approve')).toBeVisible();
  await testInfo.attach('open-product.png', { body: await page.screenshot(), contentType: 'image/png' });
});

test('edit an attribute with evidence, then approve the product', async ({ page, request }, testInfo) => {
  const { ean } = PRODUCTS.editAndApprove;
  await openProduct(page, ean);

  // This product has image candidates (the fixture's images layer), so its set must be confirmed before an approval:
  // the blocker is visible, in the bundle and on the screen, and Approve waits for it.
  const bundle = (await (await request.get(`/api/products/${ean}/review`)).json()) as { blockers: { code: string }[] };
  expect(bundle.blockers.map((blocker) => blocker.code)).toContain('IMAGES_NOT_CONFIRMED');
  await expect(page.getByTestId('blocker-IMAGES_NOT_CONFIRMED')).toBeVisible();
  await expect(page.getByTestId('decision-approve')).toBeDisabled();

  // the reviewer confirms the proposed set, through the real API (the gallery screen is a later task)
  const gallery = (await (await request.get(`/api/products/${ean}/images`)).json()) as {
    set: { lastEventId: string | null };
  };
  const confirmed = await request.put(`/api/products/${ean}/images/set`, {
    data: { items: [], confirm: true, expectedEventId: gallery.set.lastEventId },
  });
  expect(confirmed.status()).toBe(200);
  await openProduct(page, ean); // the page shows the product as it is now

  await editAttributeWithEvidence(page, COLOR.code, {
    value: 'Black',
    reason: 'The manufacturer page lists the black finish.',
    sourceUrl: 'https://shop.example.com/p/7900000001065/color',
    excerpt: 'Color: Black',
  });
  await selectAttribute(page, COLOR.code);
  await expect(page.getByTestId('attribute-value-color')).toHaveText('Black');
  await testInfo.attach('edited.png', { body: await page.screenshot(), contentType: 'image/png' });

  const approved = await approve(page);
  expect(approved.status()).toBe(200);
  await expect(page.getByTestId('decision-result')).toBeVisible();

  const state = await reviewState(request, ean);
  expect(state.review?.status).toBe('APPROVED');
  expect(state.overrides.map((o) => [o.attribute_code, o.value])).toContainEqual([expect.any(String), 'Black']);
  await testInfo.attach('approved.png', { body: await page.screenshot(), contentType: 'image/png' });
});

test('409: a second session that decides on a stale page is refused and the first change stands', async ({
  browser,
  request,
}, testInfo) => {
  const { ean } = PRODUCTS.conflict;
  const first = await sessionAs(browser, USERS.reviewer);
  const second = await sessionAs(browser, USERS.admin);
  try {
    // both sessions open the product at the same state
    await openProduct(first.page, ean);
    await openProduct(second.page, ean);

    // the first saves an edit with evidence, which moves the product's last event
    await editAttributeWithEvidence(first.page, COLOR.code, {
      value: 'Silver',
      reason: 'Seen on the retailer page.',
      sourceUrl: 'https://shop.example.com/p/7900000001096/color',
      excerpt: 'Color: Silver',
    });

    // the second still shows the old state and tries to approve it
    const refused = await approve(second.page);
    expect(refused.status()).toBe(409);
    expect(((await refused.json()) as { code?: string; error?: string }).code ?? '').toMatch(/REVIEW_STALE/);
    await expect(second.page.getByTestId('conflict-dialog')).toBeVisible();
    await expect(second.page.getByTestId('conflict-dialog')).toContainText(/color/i);
    // Cancel closes the dialog and changes nothing: the page stays on its old state
    await second.page.getByTestId('conflict-cancel').click();
    await expect(second.page.getByTestId('conflict-dialog')).toBeHidden();
    await testInfo.attach('conflict-second-session.png', {
      body: await second.page.screenshot(),
      contentType: 'image/png',
    });

    // nothing was approved, and the first session's edit is still the effective one
    const state = await reviewState(request, ean);
    expect(state.review?.status).not.toBe('APPROVED');
    expect(state.overrides.map((o) => o.value)).toContain('Silver');
  } finally {
    await first.context.close();
    await second.context.close();
  }
});

test('axe runs on the workstation and attaches its report', async ({ page }, testInfo) => {
  await openProduct(page, PRODUCTS.editAndApprove.ean);
  const summary = await scan(page, testInfo, 'workstation');
  // Recorded, not gated: QA-2 sets zero serious/critical per route.
  testInfo.annotations.push({ type: 'axe', description: JSON.stringify(summary) });
  expect(summary.url).toContain(PRODUCTS.editAndApprove.ean);
});
