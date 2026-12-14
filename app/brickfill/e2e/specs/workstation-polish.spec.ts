import { expect, test, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from '../support/fixture';
import { clearValues, openProduct, selectAttribute, waitForScreen } from '../support/review';

/**
 * QA round 1 of the review workstation: how many reads a product costs, clearing a value with a reason, a queue that
 * is hours old, and the phone. Each test has its own fixture product.
 */

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

const SHELL = new Set(['/api/config', '/api/enrichment/requests', '/api/review/queue/summary']);
const admin = { 'X-Dev-User': USERS.admin };

function countReads(page: Page) {
  const reads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.startsWith('/api/')) reads.push(url.pathname + url.search);
  });
  return reads;
}

test.describe('reads', () => {
  test('a product opens with a bounded number of reads: cold, and walking on to the next one', async ({ page }) => {
    const reads = countReads(page);
    const readAhead = page.waitForRequest(
      (request) =>
        request.method() === 'GET' &&
        /\/api\/products\/(\d+)\/review$/.test(request.url()) &&
        !request.url().includes(PRODUCTS.keyboard.ean)
    );
    // the page's timers are the test's: the read-ahead waits a second, which the test runs past instead of waiting for it
    await page.clock.install();
    await openProduct(page, PRODUCTS.keyboard.ean);
    await expect(page.getByTestId('queue-position')).toBeVisible();
    await page.clock.runFor(1_500);
    await readAhead;
    await page.waitForLoadState('networkidle');
    // the shell has its own reads (config, runs, the Review count); the workstation's own are bounded
    const cold = reads.filter((read) => !SHELL.has(read.split('?')[0]!));
    expect(cold.length, cold.join('\n')).toBeLessThanOrEqual(12);
    // the catalog order is asked first: impact only when the server said it has signals, never blindly
    const firstQueueRead = reads.find((read) => read.startsWith('/api/catalog/products?tab=review'));
    expect(firstQueueRead).toContain('sort=title');
    // no identical read twice at once (a double effect, a prefetch and its use)
    expect(new Set(cold).size, cold.join('\n')).toBe(cold.length);

    reads.length = 0;
    const position = await page.getByTestId('queue-position').innerText();
    await page.getByTestId('queue-next').click();
    await expect(page.getByTestId('queue-position')).not.toHaveText(position);
    await page.clock.runFor(1_500);
    await page.waitForLoadState('networkidle');
    // everything this open cost, the shell's Review count included; the shell's runs poll (every 5 s while a run is
    // open, as the fixture's seeded one is) is not the product's own cost and lands in the window by chance
    const opened = reads.filter((read) => read.split('?')[0] !== '/api/enrichment/requests');
    expect(opened.length, opened.join('\n')).toBeLessThanOrEqual(8);
  });
});

test.describe('clear value', () => {
  test('R asks why (3 to 500 characters, five quick reasons) and the reason is what is sent', async ({ page }) => {
    const { ean } = PRODUCTS.clear;
    await openProduct(page, ean);
    await selectAttribute(page, 'storage');
    const checks: unknown[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes('/check')) checks.push(request.postDataJSON());
    });

    await page.keyboard.press('r');
    await expect(page.getByTestId('clear-popover')).toBeVisible();
    await expect(page.getByTestId('clear-confirm')).toBeDisabled();
    await expect(page.locator('[data-testid^="clear-quick-"]')).toHaveCount(5);
    await page.getByTestId('clear-reason').fill('ab');
    await expect(page.getByTestId('clear-confirm')).toBeDisabled();
    await page.getByTestId('clear-quick-NOT_ON_SOURCE').click();
    await expect(page.getByTestId('clear-reason')).toHaveValue('Not on the source');
    await expect(page.getByTestId('clear-confirm')).toBeEnabled();

    // Escape takes it back: nothing was written
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('clear-popover')).toBeHidden();
    expect(checks).toEqual([]);

    await page.keyboard.press('r');
    await page.getByTestId('clear-quick-WRONG_VALUE').click();
    const saved = page.waitForResponse((r) => r.url().includes('/check') && r.request().method() === 'PUT');
    await page.getByTestId('clear-confirm').click();
    expect((await saved).status()).toBe(200);
    expect(checks).toEqual([expect.objectContaining({ state: 'CLEARED', reason: 'Wrong value' })]);
    await expect(page.getByTestId('group-toCheck').getByTestId('attribute-row-storage')).toBeVisible();
    await expect(page.getByTestId('attribute-reason-storage')).toContainText('Cleared');
  });
});

test.describe('a queue taken hours ago', () => {
  test('a product someone else decided is not edited, and Next skips it', async ({ page, request }) => {
    await page.goto('/review');
    await expect(page.getByTestId('review-start')).toBeEnabled();
    await page.getByTestId('review-start').click();
    await waitForScreen(page, 'workstation');
    const eans = await page.evaluate(
      () => (JSON.parse(sessionStorage.getItem('brickfill.review.queue') ?? '{}') as { eans?: string[] }).eans ?? []
    );
    const [first, decided, following] = eans as [string, string, string];
    const special = new Set(Object.values(PRODUCTS).map((product) => product.ean));
    expect([first, decided, following].some((ean) => special.has(ean))).toBe(false);

    // another reviewer approves the second product of the snapshot
    const bundle = (await (await request.get(`/api/products/${decided}/review`, { headers: admin })).json()) as {
      runId: string;
      lastEventId: string | null;
    };
    const approved = await request.put(`/api/products/${decided}/review`, {
      headers: admin,
      data: { status: 'APPROVED', runId: bundle.runId, basedOnEventId: bundle.lastEventId },
    });
    expect(approved.status()).toBe(200);

    // Next passes over it, silently
    await page.keyboard.press(']');
    await expect(page).toHaveURL(new RegExp(`/review/${following}`));
    await waitForScreen(page, 'workstation');

    // going back to it shows one line and Next, and no way to decide again
    await page.keyboard.press('[');
    await expect(page).toHaveURL(new RegExp(`/review/${decided}`));
    await expect(page.getByTestId('decision-decided')).toContainText('Approved');
    await expect(page.getByTestId('decision-approve')).toHaveCount(0);
    await expect(page.getByTestId('decision-next')).toBeVisible();
  });
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the first value to check is on the first screen, icon controls are 44x44, nothing is read ahead', async ({
    page,
    request,
  }) => {
    const { ean } = PRODUCTS.phone;
    await clearValues(request, ean, 2);
    const others: string[] = [];
    page.on('request', (r) => {
      const match = /\/api\/products\/(\d+)\/review$/.exec(r.url());
      if (match && match[1] !== ean) others.push(match[1]!);
    });
    // the page's timers are the test's (no real waiting): installed before the page runs, advanced explicitly below
    await page.clock.install();
    await openProduct(page, ean);

    // the first row is whole and not under the decision bar, without scrolling
    const row = page.getByTestId('group-toCheck').locator('li button').first();
    await expect(row).toBeVisible();
    const rowBox = (await row.boundingBox())!;
    const barBox = (await page.getByTestId('decision-bar').boundingBox())!;
    expect(rowBox.y).toBeGreaterThanOrEqual(0);
    expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(barBox.y);

    // icon controls under a coarse pointer: 44 x 44
    await page.getByTestId('identity-details-toggle').click();
    for (const id of ['copy-gtin', 'queue-previous', 'queue-next']) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect([id, Math.round(box.width) >= 44, Math.round(box.height) >= 44]).toEqual([id, true, true]);
    }

    // what scrolls into view stops above the sticky decision bar, not behind it
    const padding = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom)
    );
    expect(padding).toBeGreaterThanOrEqual((await page.getByTestId('decision-bar').boundingBox())!.height);
    // with Details open the page still scrolls fully clear of the sticky decision bar
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect
      .poll(async () => {
        const last = (await page.getByTestId('editorial-texts').boundingBox())!;
        const decision = (await page.getByTestId('decision-bar').boundingBox())!;
        return last.y + last.height <= decision.y + 1;
      })
      .toBe(true);

    // touch screens do not read the next product ahead: the page's own clock is run past the one second it would wait
    await page.clock.runFor(2_500);
    await page.waitForLoadState('networkidle');
    expect(others).toEqual([]);
  });
});

test.describe('contrast while a button changes state', () => {
  test('Start reviewing never shows a half-faded frame when it becomes enabled (axe paints what is on screen)', async ({
    page,
  }) => {
    // every frame from the first paint: the button's opacity may be 0.5 (disabled) or 1, never in between
    await page.addInitScript(() => {
      const frames: number[] = [];
      (window as unknown as { __opacities: number[] }).__opacities = frames;
      const tick = () => {
        const button = document.querySelector('[data-testid=review-start]');
        if (button) frames.push(Number(getComputedStyle(button).opacity));
        requestAnimationFrame(tick);
      };
      tick();
    });
    await page.goto('/review');
    await expect(page.getByTestId('review-start')).toBeEnabled();
    const sampled = () => page.evaluate(() => (window as unknown as { __opacities: number[] }).__opacities);
    // keep sampling until there are enough frames after the button became enabled to say it settled
    await expect.poll(async () => (await sampled()).length).toBeGreaterThan(30);
    const frames = await sampled();
    expect(frames.filter((opacity) => opacity !== 0.5 && opacity !== 1)).toEqual([]);
  });
});
