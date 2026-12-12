import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * The catalog on a phone and under a slow network (FE-2). Touch targets are measured as hit areas, not boxes: the
 * point of a 44px target is where a finger lands, and some controls keep a small look with an invisible larger area.
 */

const TARGET = 44;

/**
 * True when a 44x44 square around the control's centre lands on the control (or inside it): the four edge midpoints
 * and four points inside the corners. Hit testing follows rounded corners, so the corner points sit inside them.
 */
async function hasHitArea(locator: Locator): Promise<boolean> {
  return locator.evaluate((element, size) => {
    const box = element.getBoundingClientRect();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const edge = size / 2 - 1; // a pixel inside the square's edge
    const corner = edge - 6; // clear of a 6px radius
    return [
      [-edge, 0],
      [edge, 0],
      [0, -edge],
      [0, edge],
      [-corner, -corner],
      [corner, -corner],
      [-corner, corner],
      [corner, corner],
    ].every(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + dx!, cy + dy!);
      return hit !== null && (hit === element || element.contains(hit));
    });
  }, TARGET);
}

async function expectTouchTargets(page: Page, locators: Locator[]) {
  for (const locator of locators) {
    // elementFromPoint only sees what is on screen; centre it so the sticky top bar and bottom tabs do not cover it
    await locator.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
    await expect(locator).toBeVisible();
    expect(
      await hasHitArea(locator),
      `${(await locator.getAttribute('data-testid')) ?? (await locator.textContent())} has a 44x44 hit area`
    ).toBe(true);
  }
}

test.describe('on a phone (coarse pointer)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('row checkboxes, tabs, chips, the exception flag and the selection bar have a 44x44 hit area', async ({
    page,
  }, testInfo) => {
    await page.goto('/catalog');
    await expect(page.getByTestId('catalog-results')).toBeVisible();
    const boxes = page.locator('[data-testid^="catalog-select-79"]');
    await expectTouchTargets(page, [boxes.nth(0), boxes.nth(1), boxes.nth(4)]);
    await expectTouchTargets(page, [page.getByTestId('catalog-tab-all'), page.getByTestId('catalog-tab-review')]);
    await expectTouchTargets(page, [page.locator('a:has([data-testid="flag-exception"])').first()]);

    await boxes.nth(0).click();
    const bar = page.getByTestId('catalog-selection-bar');
    await expect(bar).toBeVisible();
    await expectTouchTargets(page, [page.getByTestId('catalog-selection-clear')]);
    await testInfo.attach('catalog-mobile-selection.png', { body: await page.screenshot(), contentType: 'image/png' });

    await page.goto('/catalog?q=kestrel&category=Phones&tab=review');
    await expect(page.getByTestId('catalog-chips')).toBeVisible();
    await expectTouchTargets(page, [
      page.getByTestId('catalog-chip-q'),
      page.getByTestId('catalog-chip-category'),
      page.getByRole('button', { name: /clear search/i }),
    ]);
  });
});

test('a select-all that answers after the filter changed does not leak into the new view', async ({ page }) => {
  // the answer for "All" (59 matching) is held until the person has moved on, then released
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let handled!: (at: number) => void;
  const handlerDone = new Promise<number>((resolve) => (handled = resolve));
  const holdMs = Number(process.env.E2E_SELECT_ALL_HOLD_MS ?? 0); // a longer hold proves the test waits for it
  await page.route('**/api/catalog/select-all', async (route) => {
    await gate;
    if (holdMs) await new Promise((resolve) => setTimeout(resolve, holdMs));
    // the page aborts this request when the filter changes; fulfilling an aborted request is a no-op
    await route.continue().catch(() => undefined);
    handled(Date.now());
  });

  await page.goto('/catalog');
  await expect(page.getByTestId('catalog-results')).toBeVisible();
  await page.getByTestId('catalog-select-page').click();
  const settled = page
    .waitForEvent('requestfinished', (request) => request.url().endsWith('/api/catalog/select-all'))
    .then(() => 'finished' as const)
    .catch(() => 'failed' as const);
  const failed = page
    .waitForEvent('requestfailed', (request) => request.url().endsWith('/api/catalog/select-all'))
    .then(() => 'failed' as const);
  await page.getByTestId('catalog-select-all').click();

  // the person moves on to a three-product tab before the answer comes
  await page.getByTestId('catalog-tab-not_enriched').click();
  await expect(page).toHaveURL(/tab=not_enriched/);
  await expect(page.getByTestId('catalog-showing')).toContainText(/of 3 /);
  const releasedAt = Date.now();
  release();

  // deterministic: wait until the browser is done with that request (answered, or aborted by the page), then let
  // React commit whatever it would do with it (two animation frames) before asserting nothing leaked
  const [outcome, handledAt] = await Promise.all([Promise.race([settled, failed]), handlerDone]);
  expect(['finished', 'failed']).toContain(outcome);
  expect(handledAt - releasedAt).toBeGreaterThanOrEqual(holdMs);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await expect(page.getByTestId('catalog-scope-banner')).toHaveCount(0);
  await expect(page.getByText(/matching/i)).toHaveCount(0);
});

test.describe('state tabs on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('fade at the right edge while tabs are hidden, and not at the end', async ({ page }) => {
    await page.goto('/catalog');
    const list = page.getByTestId('catalog-tabs').locator('[data-slot="tabs-list"]');
    await expect(list).toHaveAttribute('data-overflow', 'more');
    expect(await list.evaluate((node) => getComputedStyle(node).maskImage)).toContain('gradient');

    await list.evaluate((node) => node.scrollTo({ left: node.scrollWidth }));
    await expect(list).toHaveAttribute('data-overflow', 'end');
    expect(await list.evaluate((node) => getComputedStyle(node).maskImage)).toBe('none');

    await list.evaluate((node) => node.scrollTo({ left: 0 }));
    await expect(list).toHaveAttribute('data-overflow', 'more');
  });
});
