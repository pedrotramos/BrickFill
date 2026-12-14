import { expect, test, type Locator, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { editAttributeWithEvidence, openProduct, selectAttribute } from '../support/review';
import { controlFailures } from '../support/controls';
import { touchTargetFailures } from '../support/touch';

/**
 * The two surfaces the plan lists as not covered by a visual check: the confirmation dialogs (a refused save, "restore
 * the AI value") and the evidence panel of an edited value, in its desktop pane and in the bottom sheet.
 *
 * These are structure and computed-style checks, not screenshot baselines. A committed `toHaveScreenshot` baseline is
 * only worth having if it is the one the CI renders (Linux, its fonts, its antialiasing), and one made on a developer's
 * Mac would fail there; the checks below say what a baseline would catch (a dialog that is not centred, not opaque, wider
 * than the screen, with its buttons in another order, a sheet that is not at the bottom) and they do not depend on
 * the machine. The pictures are attached to the report for a person to look at.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

const { ean } = PRODUCTS.surfaces;
const EDIT = {
  value: '256 GB',
  reason: 'The retailer page lists 256 GB.',
  sourceUrl: 'https://shop.example.com/p/phone/storage',
  excerpt: 'Storage: 256 GB internal',
};

/** The computed look of a dialog or sheet: where it is, how it is painted and what is behind it. */
async function look(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const alpha = (color: string) => {
      const parts = color.match(/[\d.]+/g)?.map(Number) ?? [];
      return color.startsWith('rgba') || color.startsWith('color(') ? (parts[parts.length - 1] ?? 1) : 1;
    };
    const overlay = [...document.querySelectorAll('[data-state=open]')].find(
      (node) =>
        node !== element &&
        getComputedStyle(node).position === 'fixed' &&
        node.getBoundingClientRect().width >= innerWidth - 1
    );
    return {
      position: style.position,
      zIndex: Number(style.zIndex),
      opaque: alpha(style.backgroundColor) === 1,
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      viewport: { width: innerWidth, height: innerHeight },
      overlayAlpha: overlay ? alpha(getComputedStyle(overlay).backgroundColor) : 0,
      scrollsSideways: element.scrollWidth > element.clientWidth + 1,
    };
  });
}

/** Two tabs: the second has the old page when the first moves the product on, and its decision is refused. */
async function refusedRejection(page: Page, other: Page, attribute: { code: string; value: string }) {
  await openProduct(page, ean);
  await openProduct(other, ean);
  await editAttributeWithEvidence(other, attribute.code, { ...EDIT, value: attribute.value });
  await page.getByTestId('decision-reject').click();
  await page.getByRole('radio', { name: 'Other' }).click();
  await page.getByTestId('reject-note').fill('Not this phone');
  const refused = page.waitForResponse((r) => /\/review$/.test(r.url()) && r.request().method() === 'PUT');
  await page.getByTestId('reject-confirm').click();
  expect((await refused).status()).toBe(409);
  await expect(page.getByTestId('conflict-dialog')).toBeVisible();
}

test.describe('the confirmation dialogs', () => {
  test('a refused save says who and what, in the order Cancel, Use theirs, Keep mine, centred and above a dimmed page', async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });
    try {
      const page = await context.newPage();
      await refusedRejection(page, await context.newPage(), { code: 'storage', value: '256 GB' });
      const dialog = page.getByTestId('conflict-dialog');
      await expect(dialog).toHaveAttribute('role', 'alertdialog');
      await expect(dialog.getByRole('heading', { name: 'Someone saved this first' })).toBeVisible();
      // what changed is a table with a caption and row headers, not a paragraph
      const changes = dialog.getByTestId('conflict-changes');
      await expect(changes.getByRole('rowheader').first()).toBeVisible();
      await expect(changes).toContainText('256 GB');
      // the three answers, in this order, and the one that keeps the person's text is the primary action
      await expect(dialog.getByRole('button')).toHaveText(['Cancel', 'Use theirs', 'Keep mine']);
      const keep = dialog.getByTestId('conflict-keep-mine');
      const primary = await keep.evaluate((node) => getComputedStyle(node).backgroundColor);
      const theirs = await dialog
        .getByTestId('conflict-take-theirs')
        .evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(primary).not.toBe(theirs);
      // focus is inside the dialog, never on the page behind it
      expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);

      const seen = await look(dialog);
      expect(seen.position).toBe('fixed');
      expect(seen.opaque, 'the dialog is painted opaque').toBe(true);
      expect(seen.overlayAlpha, 'the page behind is dimmed').toBeGreaterThan(0);
      expect(seen.scrollsSideways).toBe(false);
      const centre = seen.box.x + seen.box.width / 2;
      expect(Math.abs(centre - seen.viewport.width / 2)).toBeLessThan(2);
      expect(seen.box.x).toBeGreaterThanOrEqual(0);
      expect(seen.box.x + seen.box.width).toBeLessThanOrEqual(seen.viewport.width);
      expect(seen.box.y + seen.box.height).toBeLessThanOrEqual(seen.viewport.height);
      await testInfo.attach('conflict-dialog.png', { body: await page.screenshot(), contentType: 'image/png' });
    } finally {
      await context.close();
    }
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('the same dialog fits the screen, does not scroll sideways and its buttons are 44 x 44 targets', async ({
      browser,
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        extraHTTPHeaders: { 'X-Dev-User': USERS.admin },
      });
      try {
        const page = await context.newPage();
        await refusedRejection(page, await context.newPage(), { code: 'color', value: 'Silver' });
        const dialog = page.getByTestId('conflict-dialog');
        const seen = await look(dialog);
        expect(seen.box.x).toBeGreaterThanOrEqual(0);
        expect(seen.box.x + seen.box.width).toBeLessThanOrEqual(seen.viewport.width);
        expect(seen.scrollsSideways).toBe(false);
        expect(await touchTargetFailures(page, { root: '[data-testid=conflict-dialog]' })).toEqual([]);
        await testInfo.attach('conflict-dialog-phone.png', { body: await page.screenshot(), contentType: 'image/png' });
      } finally {
        await context.close();
      }
    });
  });
});

test.describe('the evidence of an edited value', () => {
  /** Edits Screen size with its evidence and opens it: the panel now says who changed it, why, and offers to restore. */
  async function editedValue(page: Page) {
    await openProduct(page, ean);
    await editAttributeWithEvidence(page, 'screen_size', { ...EDIT, value: '6.9 in' });
    await selectAttribute(page, 'screen_size');
  }

  test('the desktop pane shows the edit, its reason and the way back; restoring asks first, in a dialog that can be left', async ({
    page,
  }, testInfo) => {
    await editedValue(page);
    const pane = page.getByTestId('evidence-pane');
    await expect(pane.getByTestId('evidence-panel')).toContainText('Edited by');
    await expect(pane).toContainText(EDIT.reason);
    // the pane is the right-hand column: it scrolls inside itself and never pushes the page sideways
    const box = (await pane.boundingBox())!;
    expect(box.x).toBeGreaterThan((await page.viewportSize())!.width / 2 - 40);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await testInfo.attach('evidence-pane.png', { body: await page.screenshot(), contentType: 'image/png' });

    await pane.getByRole('button', { name: 'Remove edit' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('heading', { name: 'Restore the original AI value?' })).toBeVisible();
    await expect(dialog).toContainText('6.9 in');
    await expect(dialog.getByRole('button')).toHaveText(['Cancel', 'Restore AI value']);
    const seen = await look(dialog);
    expect(seen.position).toBe('fixed');
    expect(seen.opaque).toBe(true);
    expect(seen.overlayAlpha).toBeGreaterThan(0);
    expect(Math.abs(seen.box.x + seen.box.width / 2 - seen.viewport.width / 2)).toBeLessThan(2);
    // the destructive answer looks like one, and Cancel does not
    const [confirm, cancel] = await Promise.all(
      ['Restore AI value', 'Cancel'].map((name) =>
        dialog.getByRole('button', { name }).evaluate((node) => getComputedStyle(node).backgroundColor)
      )
    );
    expect(confirm).not.toBe(cancel);
    await testInfo.attach('restore-dialog.png', { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    // nothing changed, and focus is back on the button that opened it
    await expect(pane.getByRole('button', { name: 'Remove edit' })).toBeFocused();
  });

  test.describe('below 1024px', () => {
    test('the same panel is a bottom sheet: anchored to the bottom, 85% of the height, rounded on top, scrolling inside', async ({
      page,
    }, testInfo) => {
      // the edit is made at desktop width (the pane is where it is written), then the window narrows
      await openProduct(page, ean);
      await editAttributeWithEvidence(page, 'ram', { ...EDIT, value: '8 GB' });
      await page.setViewportSize({ width: 820, height: 1000 });
      await expect(page.getByTestId('evidence-pane')).toHaveCount(0);
      await selectAttribute(page, 'ram');
      const sheet = page.getByTestId('evidence-drawer');
      await expect(sheet).toBeVisible();
      await expect(sheet.getByTestId('evidence-panel')).toContainText('Edited by');
      // the sheet slides in: measure it where it has settled (its bottom edge is the window's)
      await expect
        .poll(async () => {
          const { box, viewport } = await look(sheet);
          return Math.abs(box.y + box.height - viewport.height) < 1;
        })
        .toBe(true);
      const seen = await look(sheet);
      expect(seen.position).toBe('fixed');
      expect(seen.opaque).toBe(true);
      expect(seen.overlayAlpha).toBeGreaterThan(0);
      expect(seen.box.x).toBeGreaterThanOrEqual(0);
      expect(seen.box.x + seen.box.width).toBeLessThanOrEqual(seen.viewport.width + 1);
      expect(Math.abs(seen.box.y + seen.box.height - seen.viewport.height)).toBeLessThan(2);
      expect(seen.box.height / seen.viewport.height, JSON.stringify(seen)).toBeCloseTo(0.85, 1);
      const radius = await sheet.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius];
      });
      expect(parseFloat(radius[0]!)).toBeGreaterThan(0);
      expect(parseFloat(radius[1]!)).toBeGreaterThan(0);
      expect(parseFloat(radius[2]!)).toBe(0);
      await testInfo.attach('evidence-sheet.png', { body: await page.screenshot(), contentType: 'image/png' });
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
    });
  });
});

test.describe('the shared form controls', () => {
  /*
   * The owner's screenshot: a checked checkbox in dark with a dark tick on a near-black fill (a rule of ours overrode
   * AppKit's checked fill). axe cannot see it, so these measure the computed colors of the real controls: the mark
   * against the fill it sits on (4.5:1), the edge against what is behind (3:1), in every state, in both themes.
   */
  for (const scheme of ['light', 'dark'] as const) {
    test(`checkboxes in the catalog keep their mark and edge readable in every state (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/catalog');
      const rows = page
        .locator('[data-testid^="catalog-select-"]:not([data-testid="catalog-select-page"])')
        .locator('visible=true');
      await expect(rows.first()).toBeVisible();
      const off = rows.first();
      const on = rows.nth(1);
      await on.click();
      await expect(on).toHaveAttribute('data-state', 'checked');
      const failures = [
        ...(await controlFailures(page, `catalog row ${scheme}`, off, 'checkbox', ['unchecked'])),
        ...(await controlFailures(page, `catalog row ${scheme}`, on, 'checkbox', ['checked', 'indeterminate'])),
      ];
      expect(failures).toEqual([]);
    });

    test(`the radio, checkbox and switch of a popover and a dialog do the same (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await openProduct(page, ean);
      await page.getByTestId('decision-reject').click();
      const reasons = page.locator('[data-testid^="reject-reason-"]');
      await reasons.first().click();
      await page.getByTestId('reject-suggest-rule').click();
      const failures = [
        ...(await controlFailures(page, `radio on ${scheme}`, reasons.first(), 'radio', ['checked'])),
        ...(await controlFailures(page, `radio off ${scheme}`, reasons.nth(1), 'radio', ['unchecked'])),
        ...(await controlFailures(
          page,
          `popover checkbox ${scheme}`,
          page.getByTestId('reject-suggest-rule'),
          'checkbox',
          ['checked', 'indeterminate']
        )),
      ];
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.keyboard.press('?');
      const single = page.getByTestId('shortcuts-single-keys');
      await expect(single).toBeVisible();
      failures.push(...(await controlFailures(page, `switch ${scheme}`, single, 'switch', ['checked', 'unchecked'])));
      expect(failures).toEqual([]);
    });
  }
});
