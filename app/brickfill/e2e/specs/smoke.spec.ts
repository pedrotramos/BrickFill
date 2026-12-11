import { expect, test, type Browser } from '@playwright/test';
import { scan } from '../support/a11y';
import { PRODUCTS, USERS } from '../support/fixture';
import { COLOR, editAttributeWithEvidence, openProduct, saveDecision } from '../support/review';

/**
 * Pre-refactor smoke test (design §11 QA-1): the review path as it works today, so the ProductPage refactor (FE-4)
 * cannot break it unnoticed. It asserts outcomes (the HTTP result and the stored state), not layout.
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

test('open a product: the review page shows its title and tabs', async ({ page }, testInfo) => {
  await openProduct(page, PRODUCTS.editAndApprove.ean);
  await expect(page.getByRole('heading', { level: 1, name: PRODUCTS.editAndApprove.title })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Attributes' })).toBeVisible();
  await testInfo.attach('open-product.png', { body: await page.screenshot(), contentType: 'image/png' });
});

test('edit an attribute with evidence, then approve the product', async ({ page, request }, testInfo) => {
  const { ean } = PRODUCTS.editAndApprove;
  await openProduct(page, ean);

  await editAttributeWithEvidence(page, COLOR.name, {
    value: 'Black',
    reason: 'The manufacturer page lists the black finish.',
    sourceUrl: 'https://shop.example.com/p/7900000001065/color',
    excerpt: 'Color: Black',
  });
  await page.getByRole('tab', { name: 'Attributes' }).click();
  await expect(page.getByRole('row', { name: /Color/ })).toContainText('Black');
  await testInfo.attach('edited.png', { body: await page.screenshot(), contentType: 'image/png' });

  const approved = await saveDecision(page, 'Approved');
  expect(approved.status()).toBe(200);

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
    await editAttributeWithEvidence(first.page, COLOR.name, {
      value: 'Silver',
      reason: 'Seen on the retailer page.',
      sourceUrl: 'https://shop.example.com/p/7900000001096/color',
      excerpt: 'Color: Silver',
    });

    // the second still shows the old state and tries to approve it
    const refused = await saveDecision(second.page, 'Approved');
    expect(refused.status()).toBe(409);
    expect(((await refused.json()) as { code?: string; error?: string }).code ?? '').toMatch(/REVIEW_STALE/);
    await expect(second.page.getByRole('alert').first()).toBeVisible();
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

test('axe runs on the product page and attaches its report', async ({ page }, testInfo) => {
  await openProduct(page, PRODUCTS.editAndApprove.ean);
  const summary = await scan(page, testInfo, 'product');
  // The pre-refactor baseline is recorded, not gated: QA-2 sets zero serious/critical per route.
  testInfo.annotations.push({ type: 'axe', description: JSON.stringify(summary) });
  expect(summary.url).toContain(PRODUCTS.editAndApprove.ean);
});
