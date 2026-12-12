import { expect, test, type Page } from '@playwright/test';
import { focused, problems, tabThrough, type Stop } from '../support/focus';
import { PRODUCTS, USERS } from '../support/fixture';
import { settle } from '../support/polish';
import { waitForScreen } from '../support/review';

/**
 * FE-9 keyboard walk (WCAG 2.4.3 focus order, 2.4.7 focus visible, 2.4.11 focus not obscured): Tab through the
 * workstation, the Images step, the Catalog gallery and the dialogs, on a desktop and on a phone, and at every stop check
 * that the focused control is on screen and that nothing (the sticky decision bar, the phone's header and tab bar)
 * covers the middle of it. Read-only: it only moves focus and opens and closes things.
 */

// a reviewer, not the admin of the other two polish specs: reads are limited per person, and walking every route first
// would leave the admin with none for this one
test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

const SIZES = [
  { name: 'desktop', width: 1280, height: 720 },
  { name: 'phone', width: 390, height: 844 },
] as const;

/** The stops, in the order the document has them (no positive tabindex anywhere reorders a page). */
const inDocumentOrder = (stops: Stop[]) => stops.every((stop, at) => at === 0 || stop.index > stops[at - 1]!.index);

/** Asserts that `ids` are all stops, and appear in this order. */
function expectOrder(stops: Stop[], ids: string[]) {
  const positions = ids.map((id) => stops.findIndex((stop) => stop.id === id));
  expect(positions.map((position, at) => `${ids[at]}: ${position}`)).not.toContainEqual(expect.stringMatching(/: -1$/));
  expect(positions, `order of ${ids.join(' → ')}`).toEqual([...positions].sort((a, b) => a - b));
}

async function openWorkstation(page: Page, ean: string, step?: 'images') {
  await page.goto(`/review/${ean}${step ? `?step=${step}` : ''}`);
  await waitForScreen(page, 'workstation');
  if (step) await page.getByTestId('images-gallery').waitFor();
  await settle(page);
}

for (const size of SIZES) {
  test.describe(`on a ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });
    const phone = size.name === 'phone';

    test('workstation: skip link first, the DOM order, the decision bar last, nothing covered', async ({ page }) => {
      await openWorkstation(page, PRODUCTS.keyboard.ean);
      const stops = await tabThrough(page, 80);
      expect(stops[0]?.id).toBe('Skip to content');
      expect(inDocumentOrder(stops), stops.map((stop) => stop.id).join(' > ')).toBe(true);
      expectOrder(stops, [
        'Skip to content',
        'queue-next',
        'step-content',
        'attribute-search',
        'decision-skip',
        'decision-reject',
        'decision-approve',
      ]);
      // on a phone the tab bar comes after the page, on a desktop the sidebar before it
      if (phone) expectOrder(stops, ['decision-approve', 'tab-overview', 'tab-review', 'tab-more']);
      else expectOrder(stops, ['Skip to content', 'nav-overview', 'nav-audit', 'queue-next']);
      expect(problems(stops)).toEqual([]);
    });

    test('workstation with the values open: rows, evidence pane and decision bar, nothing covered', async ({
      page,
    }) => {
      await openWorkstation(page, PRODUCTS.keyboard.ean);
      await page.getByTestId('group-toggle-verified').click();
      await expect(page.getByTestId('group-toggle-verified')).toHaveAttribute('aria-expanded', 'true');
      await page.getByTestId('attribute-search').focus();
      const stops = await tabThrough(page, 60);
      expect(inDocumentOrder(stops)).toBe(true);
      expect(stops.some((stop) => stop.id.startsWith('attribute-row-'))).toBe(true);
      expect(problems(stops)).toEqual([]);
    });

    test(
      phone
        ? 'a selected value opens its evidence as a sheet that holds focus and gives it back'
        : 'J walks down the values; the selected one is never under the decision bar',
      async ({ page }) => {
        await openWorkstation(page, PRODUCTS.keyboard.ean);
        await page.getByTestId('group-toggle-verified').click();
        const row = page.getByTestId('attribute-row-color');
        if (phone) {
          await row.focus();
          await page.keyboard.press('Enter');
          const sheet = page.getByRole('dialog');
          await expect(sheet).toBeVisible();
          await settle(page);
          const stops = await tabThrough(page, 30, '[role="dialog"]');
          expect(stops.length).toBeGreaterThan(0);
          expect(problems(stops)).toEqual([]);
          await page.keyboard.press('Escape');
          await expect(sheet).toBeHidden();
          await expect(row).toBeFocused();
          return;
        }
        await row.click();
        const seen = new Set<string>();
        for (let step = 0; step < 14; step += 1) {
          await page.keyboard.press('j');
          await page.evaluate(
            () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
          );
          const current = await focused(page, null, '[data-testid^="attribute-row-"][aria-current="true"]');
          expect(current, 'a row is selected').not.toBeNull();
          seen.add(current!.id);
          expect(problems(current ? [current] : [])).toEqual([]);
        }
        expect(seen.size, 'J moved through the list').toBeGreaterThan(1);
      }
    );

    test('Images step: DOM order, the confirm button before the tiles, nothing covered', async ({ page }) => {
      await openWorkstation(page, PRODUCTS.editAndApprove.ean, 'images');
      const stops = await tabThrough(page, 80);
      expect(inDocumentOrder(stops), stops.map((stop) => stop.id).join(' > ')).toBe(true);
      expect(stops.filter((stop) => stop.id.startsWith('image-tile-')).length).toBeGreaterThanOrEqual(2);
      const firstTile = stops.find((stop) => stop.id.startsWith('image-tile-'))!;
      expectOrder(stops, ['step-images', 'images-confirm', firstTile.id, 'decision-skip']);
      expect(problems(stops)).toEqual([]);
    });

    test('Catalog gallery: select and open of every tile in order, nothing under the header or the bars', async ({
      page,
    }) => {
      await page.goto('/catalog?view=gallery');
      await page.getByTestId('catalog-gallery-grid').waitFor();
      await settle(page);
      const stops = await tabThrough(page, 160);
      expect(inDocumentOrder(stops)).toBe(true);
      const tiles = stops.filter((stop) => /^catalog-(select|open)-\d+$/.test(stop.id));
      expect(tiles.length).toBeGreaterThan(20);
      expect(problems(stops)).toEqual([]);
    });
  });
}

test.describe('dialogs on a desktop', () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  /** Opens with the keyboard, keeps focus inside while tabbing both ways, and Escape gives it back where it was. */
  async function expectModal(page: Page, open: () => Promise<void>, dialog: string, opener: string | null) {
    await open();
    const root = page.getByTestId(dialog);
    await expect(root).toBeVisible();
    await settle(page);
    const first = await focused(page, `[data-testid="${dialog}"]`);
    expect(first, 'focus moved into the dialog').not.toBeNull();
    expect(first!.outsideScope).toBe(false);
    const forward = await tabThrough(page, 40, `[data-testid="${dialog}"]`).catch(() => []);
    expect(problems(forward)).toEqual([]);
    for (let step = 0; step < 4; step += 1) {
      await page.keyboard.press('Shift+Tab');
      expect((await focused(page, `[data-testid="${dialog}"]`))?.outsideScope).toBe(false);
    }
    await page.keyboard.press('Escape');
    await expect(root).toBeHidden();
    if (opener) await expect(page.getByTestId(opener)).toBeFocused();
  }

  test('the shortcuts dialog traps focus and returns it to the button that opened it', async ({ page }) => {
    await openWorkstation(page, PRODUCTS.keyboard.ean);
    const opener = page.getByTestId('shell-shortcuts');
    await expectModal(
      page,
      async () => {
        await opener.focus();
        await page.keyboard.press('Enter');
      },
      'shortcuts-dialog',
      'shell-shortcuts'
    );
  });

  test('the command palette traps focus and returns it to where it was', async ({ page }) => {
    await openWorkstation(page, PRODUCTS.keyboard.ean);
    await expectModal(
      page,
      async () => {
        await page.getByTestId('nav-catalog').focus();
        // Desktop Chrome's emulated user agent is Windows, so the app's Mod is Ctrl whatever the host is
        await page.keyboard.press('Control+k');
      },
      'command-palette',
      'nav-catalog'
    );
  });

  test('Reject opens its popover with focus inside, Escape returns to Reject, nothing is covered', async ({ page }) => {
    await openWorkstation(page, PRODUCTS.keyboard.ean);
    const reject = page.getByTestId('decision-reject');
    await reject.focus();
    await page.keyboard.press('Enter');
    const popover = page.getByTestId('reject-popover');
    await expect(popover).toBeVisible();
    await settle(page);
    const inside = await focused(page, '[data-testid="reject-popover"]');
    expect(inside?.outsideScope, 'focus moved into the popover').toBe(false);
    const stops = await tabThrough(page, 12, '[data-testid="reject-popover"]');
    expect(problems(stops.filter((stop) => !stop.outsideScope))).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(reject).toBeFocused();
  });
});
