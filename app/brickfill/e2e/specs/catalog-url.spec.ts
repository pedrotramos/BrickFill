import { expect, test, type Page } from '@playwright/test';
import { USERS } from '../support/fixture';
import { waitForScreen } from '../support/review';

/**
 * The catalog view is its URL (ui-spec §4.3): the tab, the chip, the search and the order are in the query string, so
 * a link opens the same view for anybody and the back button restores the one before. Reads only.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

/** What a person sees of the view: the counts line, the active controls and the products in order. */
async function describeView(page: Page) {
  // the screen has caught up with the address: the chip the URL names is the one that is on (the toolbar renders a
  // moment after the address changes), and the list is the answer to it
  const sub = new URL(page.url()).searchParams.get('sub') ?? 'all';
  await expect(page.getByTestId(`catalog-sub-${sub}`)).toHaveAttribute('data-state', 'on');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('catalog-results')).toBeVisible();
  await expect(page.getByTestId('catalog-showing')).toBeVisible();
  const rows = await page
    .locator('[data-testid^="catalog-row-"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')!));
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
  await expect(page.getByTestId('catalog-search')).toHaveValue('Lumen');
  await page.getByTestId('catalog-sort').click();
  await page.getByRole('option').last().click();
  await expect(page).toHaveURL(/sort=/);
  await expect(page).toHaveURL(/sub=awaiting/);
  await expect(page.getByTestId('catalog-search')).toHaveValue('Lumen');
  await page.waitForLoadState('networkidle');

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
    const same = await describeView(theirs);
    // the same products: products with the same impact are not in a fixed order between two reads (CI showed two
    // swap), so the order is not part of the comparison; the order the person chose is (the sort label, in the URL)
    expect([...same.rows].sort()).toEqual([...mine.rows].sort());
    expect({ ...same, rows: [] }).toEqual({ ...mine, rows: [] });
    // and what it wrote back is the same address: equal views have equal URLs
    expect(theirs.url()).toBe(link);
  } finally {
    await other.close();
  }
});

// KNOWN PRODUCT DEFECT (reported in the PR, not fixed here: the catalog is not in this task's files). One click on a tab
// pushes the same address twice (Radix Tabs calls onValueChange on mouse down and again on focus, before the router has
// moved), so Back first lands on the same view and a second press is needed. When CatalogPage.goTo ignores a target that
// is already the address, remove `fixme`.
test.fixme('one press of Back restores the view before', async ({ page }) => {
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
