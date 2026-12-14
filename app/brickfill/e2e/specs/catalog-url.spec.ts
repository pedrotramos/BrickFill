import { expect, test, type Page } from '@playwright/test';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';
import { expectSegmented, selectedTextContrast } from '../support/segmented';

/**
 * The catalog view is its URL (ui-spec §4.3): the tab, the chip, the search and the order are in the query string, so
 * a link opens the same view for anybody and the back button restores the one before. Reads only.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

const renderedRows = (page: Page) =>
  page
    .locator('[data-testid^="catalog-row-"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')!));

/**
 * The products, in order, that the server gives for the view the address names, read now (fewer than a page here, so
 * one read is the whole list). The page asks the same endpoint with the same parameters (client/src/lib/catalog-url.ts
 * `toProductsQuery`); `limit` is raised so the answer is never cut by a page size.
 */
async function serverRows(page: Page): Promise<string[]> {
  const query = new URL(page.url()).searchParams;
  const params = new URLSearchParams({
    tab: query.get('tab') ?? 'all',
    sort: query.get('sort') ?? 'title',
    limit: '100',
  });
  for (const key of ['sub', 'q', 'category'] as const) {
    const value = query.get(key);
    if (value) params.set(key, value);
  }
  const response = await page.request.get(`/api/catalog/products?${params}`);
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { rows: { ean: string }[] };
  return body.rows.map((row) => `catalog-row-${row.ean}`);
}

/**
 * What a person sees of the view: the counts line, the active controls and the products in order.
 *
 * The address and the controls change before the list does: on CI the sort label already said "Impact" while the rows
 * on screen were still the list sorted by title (the answer to the new sort had not been drawn). So the view is read
 * only once the rows on screen are, in order, what the server gives for the address's own view, read at the same
 * moment; a stale list can never be taken for the view.
 */
async function describeView(page: Page) {
  // the chip the URL names is the one that is on (the toolbar renders a moment after the address changes)
  const sub = new URL(page.url()).searchParams.get('sub') ?? 'all';
  await expect(page.getByTestId(`catalog-sub-${sub}`)).toHaveAttribute('data-state', 'on');
  await expect(page.getByTestId('catalog-results')).toBeVisible();
  await expect(page.getByTestId('catalog-showing')).toBeVisible();
  const expected = await serverRows(page);
  expect(expected.length).toBeGreaterThan(1); // an order needs two products to mean anything
  await expect
    .poll(() => renderedRows(page), { message: 'rows on screen, in the order the server gives' })
    .toEqual(expected);
  const rows = await renderedRows(page);
  return {
    showing: await page.getByTestId('catalog-showing').innerText(),
    search: await page.getByTestId('catalog-search').inputValue(),
    sort: await page.getByTestId('catalog-sort').innerText(),
    tabs: await page
      .locator(
        '[data-testid^="catalog-tab-"][aria-selected="true"], [data-testid^="catalog-tab-"][aria-current="page"], [data-testid^="catalog-tab-"][data-state="active"]'
      )
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')!)),
    // the chip of the "Needs review" tab that is on ("all" when none was chosen)
    sub: await page
      .locator('[data-testid^="catalog-sub-"][data-state="on"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')!)),
    rows,
  };
}

test('a link reproduces the view: tab, chip, search and order, for another person with nothing stored', async ({
  page,
  browser,
}) => {
  await page.goto('/catalog');
  await waitForScreen(page, 'catalog-results');

  await page.getByTestId('catalog-tab-review').click();
  await expect(page).toHaveURL(/tab=review/);
  // each step waits for the screen, not only the address: the address moves first, and a control used before the screen
  // has caught up still holds the view it was drawn with (a person cannot be that quick; a script can)
  await expect(page.getByTestId('catalog-tab-review')).toHaveAttribute('data-state', 'active');
  await page.getByTestId('catalog-sub-awaiting').click();
  await expect(page).toHaveURL(/sub=awaiting/);
  await expect(page.getByTestId('catalog-sub-awaiting')).toHaveAttribute('data-state', 'on');
  await page.getByTestId('catalog-search').fill('Lumen');
  await expect(page).toHaveURL(/q=Lumen/);
  // the toolbar is drawn with the search once its filter chip is there; the sort below is built from that view
  await expect(page.getByTestId('catalog-chip-q')).toBeVisible();
  await page.getByTestId('catalog-sort').click();
  await page.getByRole('option').last().click();
  await expect(page).toHaveURL(/sort=impact/);
  // every part of the view survived the last change
  const address = new URL(page.url()).searchParams;
  expect([address.get('tab'), address.get('sub'), address.get('q'), address.get('sort')]).toEqual([
    'review',
    'awaiting',
    'Lumen',
    'impact',
  ]);

  const link = page.url();
  const mine = await describeView(page);
  expect(mine.rows.length).toBeGreaterThan(0);
  expect(mine.tabs.length).toBeGreaterThan(0);
  expect(mine.sub).toEqual(['catalog-sub-awaiting']);

  // somebody else, a browser with no storage at all, opens the link
  const other = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
  try {
    const theirs = await other.newPage();
    await theirs.goto(link);
    await waitForScreen(theirs, 'catalog-results');
    await theirs.waitForLoadState('networkidle');
    // the same view, exactly: the same products in the same order, the same controls, the same counts
    expect(await describeView(theirs)).toEqual(mine);
    // and what it wrote back is the same address: equal views have equal URLs
    expect(theirs.url()).toBe(link);
  } finally {
    await other.close();
  }
});

// One click on a tab pushes ONE history entry (Radix Tabs calls onValueChange on mouse down and again on focus, before the
// router has moved): Back restores the previous view with one press.
test('one press of Back restores the view before', async ({ page }) => {
  await page.goto('/catalog');
  await waitForScreen(page, 'catalog-results');
  await page.getByTestId('catalog-tab-approved').click();
  await expect(page).toHaveURL(/tab=approved/);
  await page.getByTestId('catalog-tab-rejected').click();
  await expect(page).toHaveURL(/tab=rejected/);
  await page.goBack();
  await expect(page).toHaveURL(/tab=approved/);
  await expect(page.getByTestId('catalog-tab-approved')).toHaveAttribute('data-state', 'active');
  await page.goBack();
  await expect(page).not.toHaveURL(/tab=/);
});

test('an unknown value in a link falls back to the default instead of failing', async ({ page }) => {
  await page.goto('/catalog?tab=nonsense&sort=whatever&view=hologram&sub=nope');
  await waitForScreen(page, 'catalog-results');
  await expect(page.getByTestId('catalog-tab-all')).toHaveAttribute('data-state', 'active');
  await expect(page.getByTestId('catalog-error')).toHaveCount(0);
});

test('the "Needs review" chips are one segmented control: joined, one selected', async ({ page }) => {
  await page.goto('/catalog?tab=review');
  await waitForScreen(page, 'catalog-results');
  const group = page.getByTestId('catalog-subs');
  const options = group.locator('[data-slot=toggle-group-item]');
  await expect(options.first()).toBeVisible();
  await expectSegmented(group, options);
  // the selected chip's text, its count included, reads at 4.5:1 on the selected fill (light and dark)
  await options.nth(1).click();
  await expect(options.nth(1)).toHaveAttribute('data-state', 'on');
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const { min, worst } = await selectedTextContrast(group);
    expect(min, `${scheme}: "${worst}"`).toBeGreaterThanOrEqual(4.5);
  }
});
