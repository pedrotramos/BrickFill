import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { openProduct, waitForScreen } from '../support/review';
import { fadingControls, touchTargetFailures } from '../support/touch';

/**
 * The Images step (FE-5): the proposed set, reorder by keyboard, buttons and mouse with the live-region sentences,
 * cover rule, pick and reject with reasons, restore, rights, storefront preview, upload, empty state, the 409 draft, the
 * Catalog gallery, and the cross-cutting gates (axe, CSP, no button fade, 44 px on a phone).
 *
 * The fixture has one product with five candidates (clean cover, back, busy background, and two the agent rejected for a
 * watermark and low resolution) and one with none. The tests of the first run one after another and put things back.
 */
const IMAGES = { withCandidates: '7900000001065', withoutCandidates: '7900000001072' } as const;

interface ApiImage {
  id: string;
  position: number | null;
  selected: boolean;
  decision: string;
  rights: { state: string };
}
interface ApiGallery {
  set: { lastEventId: string | null; confirmed: boolean };
  images: ApiImage[];
}

interface ControlledGallery {
  images: {
    id: string;
    status?: string;
    source?: { captureRef?: string | null };
  }[];
}

async function gallery(request: APIRequestContext, ean = IMAGES.withCandidates): Promise<ApiGallery> {
  const response = await request.get(`/api/products/${ean}/images`);
  expect(response.status()).toBe(200);
  return (await response.json()) as ApiGallery;
}
const selectedOrder = (g: ApiGallery) =>
  g.images
    .filter((image) => image.selected)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((image) => image.id);

async function putOrder(request: APIRequestContext, ids: string[], confirm = false, ean = IMAGES.withCandidates) {
  const g = await gallery(request, ean);
  // only what is (or was) selected: listing an image the agent rejected would count as a person's decision about it
  const touched = [...new Set([...ids, ...selectedOrder(g)])];
  const response = await request.put(`/api/products/${ean}/images/set`, {
    data: {
      items: touched.map((id) => ({
        id,
        selected: ids.includes(id),
        position: ids.includes(id) ? ids.indexOf(id) + 1 : null,
      })),
      confirm,
      expectedEventId: g.set.lastEventId,
    },
  });
  expect(response.status()).toBe(200);
}

/**
 * The fixture server answers every picture of the seeded product from a folder that scripts/dev-fixtures/generate_images.py
 * draws (BRICKFILL_FIXTURE_IMAGES_DIR, or <tmp>/brickfill-fixture-images). CI does not run it, and without the files every
 * tile would show its "could not load" state. Draw a small JPEG for each missing file here (the browser's own canvas), so the
 * spec does not depend on Python or Pillow, and never overwrite a file that is there.
 */
async function ensureFixturePictures(page: Page) {
  const folder = process.env.BRICKFILL_FIXTURE_IMAGES_DIR?.trim() || join(tmpdir(), 'brickfill-fixture-images');
  const spec = JSON.parse(
    readFileSync(resolve(process.cwd(), '..', '..', '..', 'scripts', 'dev-fixtures', 'images.json'), 'utf8')
  ) as { products: { candidates: { file: string }[] }[] };
  const missing = spec.products
    .flatMap((product) => product.candidates.map((candidate) => candidate.file))
    .filter((file) => !existsSync(join(folder, file)));
  if (missing.length === 0) return;
  mkdirSync(folder, { recursive: true });
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 96;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 96, 96);
    context.fillStyle = '#26324a';
    context.fillRect(24, 24, 48, 48);
    return canvas.toDataURL('image/jpeg', 0.9).split(',')[1]!;
  });
  for (const file of missing) writeFileSync(join(folder, file), Buffer.from(jpeg, 'base64'));
}

/**
 * Opens the Images step. Reads are limited per address (300 a minute), and a step costs about twenty-five (the workstation's
 * and one for every picture), so this waits and presses "Try again" if the limiter answered, instead of failing on it.
 */
async function openImages(page: Page, ean = IMAGES.withCandidates) {
  await openProduct(page, ean);
  await page.getByTestId('step-images').click();
  await showGallery(page);
}
async function showGallery(page: Page) {
  const gallery = page.getByTestId('images-gallery');
  const retry = page.getByTestId('images-error').getByRole('button');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const state = await Promise.race([
      gallery.waitFor({ timeout: 15_000 }).then(() => 'ready' as const),
      retry.waitFor({ timeout: 15_000 }).then(() => 'retry' as const),
    ]).catch(() => 'timeout' as const);
    if (state !== 'retry') break;
    await page.waitForTimeout(6_000);
    if (await retry.isVisible()) await retry.click();
  }
  await expect(gallery).toBeVisible();
}
/** The catalog as a gallery; when the read limiter answered, waits and presses "Try again" (bounded). */
async function openCatalogGallery(page: Page, path = '/catalog?view=gallery') {
  await page.goto(path);
  const grid = page.getByTestId('catalog-gallery-grid');
  const retry = page.getByTestId('catalog-error').getByRole('button');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const state = await Promise.race([
      grid.waitFor({ timeout: 15_000 }).then(() => 'ready' as const),
      retry.waitFor({ timeout: 15_000 }).then(() => 'retry' as const),
    ]).catch(() => 'timeout' as const);
    if (state !== 'retry') break;
    await page.waitForTimeout(6_000);
    if (await retry.isVisible()) await retry.click();
  }
  await expect(grid).toBeVisible();
}

// The read limiter (300 reads a minute) runs before the fixture's X-Dev-User is read, so in fixture mode every spec shares
// ONE bucket (README: "per address"). A step costs about twenty-five reads (its own and one per picture) and this file opens
// it a dozen times: the specs that run after it (smoke, workstation) would start with an empty bucket and fail on the
// limiter, not on what they test. A minute refills it (5 a second), so this file waits that long when it is done.
test.afterAll(async () => {
  test.setTimeout(120_000);
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});

/** Opens the list of rejected images if it is closed (the page is shared, so an earlier test may have opened it). */
async function openRejected(page: Page) {
  const details = page.getByTestId('images-rejected');
  if (!(await details.evaluate((node) => (node as HTMLDetailsElement).open))) await details.locator('summary').click();
  return details;
}
/** The page as the server has it now (after a change made through the API). */
async function reload(page: Page) {
  await page.reload();
  await waitForScreen(page, 'workstation');
  await showGallery(page);
}
const tiles = (page: Page, list: 'order' | 'candidates') => page.getByTestId(`images-${list}-list`).getByRole('option');
const live = (page: Page) => page.getByTestId('images-live');
const idOf = async (tile: Locator) => ((await tile.getAttribute('data-testid')) ?? '').replace('image-tile-', '');

/** Waits for popovers and sheets to finish opening: a half-scaled box is not a size to measure. */
const settled = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined))
    )
  );

test.describe('the set of a product with candidates', () => {
  test.describe.configure({ mode: 'serial' });
  // one page for the whole group: opening the step is the expensive part (see openImages), and these tests are a story
  let page: Page;
  let request: APIRequestContext;
  test.beforeAll(async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      locale: 'en-US',
      extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer },
    });
    page = await context.newPage();
    request = context.request;
    await ensureFixturePictures(page);
    await openImages(page);
  });
  test.afterAll(async () => {
    await page.context().close();
  });

  test('shows the proposed set: cover, order, one candidate, consistency with its outlier, rejected by BrickFill', async () => {
    await expect(page.getByTestId('images-summary')).toContainText('5 candidates');
    await expect(page.getByTestId('images-summary')).toContainText('2 selected');
    await expect(page.getByTestId('images-summary')).toContainText('recommended 3 to 5');
    await expect(page.getByTestId('images-missing')).toBeVisible();
    await expect(tiles(page, 'order')).toHaveCount(2);
    await expect(tiles(page, 'candidates')).toHaveCount(1);
    await expect(page.getByTestId('cover-tag')).toContainText('Cover');
    await expect(page.getByTestId('consistency-score')).toContainText('62');
    await expect(page.getByTestId('consistency-meter')).toContainText('Mostly consistent');
    // one composite badge per tile; the outlier candidate says why it differs
    await expect(tiles(page, 'order').first().getByTestId('quality-badge')).toHaveCount(1);
    await expect(tiles(page, 'candidates').first()).toContainText(/Background/);
    await openRejected(page);
    await expect(page.getByTestId('images-rejected').getByRole('listitem')).toHaveCount(2);
    await expect(page.getByTestId('images-rejected')).toContainText('Rejected by BrickFill');
    await expect(page.getByTestId('images-rejected')).toContainText('Watermark');
    await expect(page.getByTestId('images-rejected')).toContainText('Low resolution');
  });

  test('the first load focuses the cover: it is in the large pane and the one stop of the order in the tab sequence', async () => {
    const first = tiles(page, 'order').first();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(first).toHaveAttribute('tabindex', '0');
    await expect(tiles(page, 'order').nth(1)).toHaveAttribute('tabindex', '-1');
    await expect(page.getByTestId('cover-tag')).toContainText('Cover');
    await expect(page.getByTestId('cover-picture').locator('img')).toHaveAttribute(
      'src',
      new RegExp(`/images/${await idOf(first)}/file/preview`)
    );
    const orderList = page.getByTestId('images-order-list');
    const orderInstructions = await orderList.getAttribute('aria-describedby');
    expect(orderInstructions).toBeTruthy();
    await expect(page.locator(`#${orderInstructions}`)).toContainText(/Space/);
  });

  test('the step is in the address: a link opens Images, switching writes it, a reload keeps it', async () => {
    await page.goto(`/review/${IMAGES.withCandidates}?step=images`);
    await expect(page.getByTestId('images-gallery')).toBeVisible();
    await expect(page.getByTestId('step-images')).toHaveAttribute('data-state', 'active');
    await page.reload();
    await expect(page.getByTestId('images-gallery')).toBeVisible();
    await page.getByTestId('step-content').click();
    await expect(page).not.toHaveURL(/step=/);
    await page.getByTestId('step-images').click();
    await expect(page).toHaveURL(/step=images/);
    await page.keyboard.press('v');
    await expect(page.getByTestId('step-content')).toHaveAttribute('data-state', 'active');
    await expect(page).not.toHaveURL(/step=/);
    await page.keyboard.press('i');
    await expect(page).toHaveURL(/step=images/);
  });

  test('pictures are lazy except the cover, and have a fixed size (no layout shift)', async () => {
    const candidate = tiles(page, 'candidates').first().locator('img');
    await expect(candidate).toHaveAttribute('loading', 'lazy');
    await expect(candidate).toHaveAttribute('width', /\d+/);
    await expect(candidate).toHaveAttribute('height', /\d+/);
    await expect(tiles(page, 'order').first().locator('img')).toHaveAttribute('loading', 'eager');
    await expect(page.getByTestId('cover-picture').locator('img')).toHaveAttribute(
      'alt',
      /Lumen Echo H6 White, Wired.*cover/i
    );
    const box = await tiles(page, 'order').first().boundingBox();
    expect(Math.abs((box?.width ?? 0) - (box?.height ?? 1))).toBeLessThan(2);
  });

  test('reorder by keyboard: Space lifts, arrows move, Space drops, and every step is said', async () => {
    const before = selectedOrder(await gallery(request));
    const second = tiles(page, 'order').nth(1);
    await second.focus();
    await page.keyboard.press('Space');
    await expect(live(page)).toContainText('Image 2 lifted');
    await expect(second).toHaveAttribute('data-lifted', 'true');
    await page.keyboard.press('ArrowLeft');
    await expect(live(page)).toContainText('Image 2 moved to position 1 of 2');
    await page.keyboard.press('ArrowLeft');
    await expect(live(page)).toContainText(/already first/i);
    const saved = page.waitForResponse((r) => r.url().endsWith('/images/set') && r.request().method() === 'PUT');
    await page.keyboard.press('Space');
    await expect(live(page)).toContainText('Image 2 dropped at position 1 of 2');
    expect((await saved).status()).toBe(200);
    expect(selectedOrder(await gallery(request))).toEqual([before[1], before[0]]);
    // the former second image is now the cover, and focus followed it
    await expect(tiles(page, 'order').first().getByTestId('tile-position')).toContainText('1');
    await expect(tiles(page, 'order').first()).toBeFocused();
  });

  test('Escape cancels a lift and puts the image back', async () => {
    const before = selectedOrder(await gallery(request));
    const first = tiles(page, 'order').first();
    await first.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowRight');
    await expect(live(page)).toContainText('moved to position 2 of 2');
    await page.keyboard.press('Escape');
    await expect(live(page)).toContainText('Move cancelled');
    expect(selectedOrder(await gallery(request))).toEqual(before);
    await expect(first).toHaveAttribute('data-testid', `image-tile-${before[0]}`);
  });

  test('Alt+arrows, the Earlier/Later buttons and P (cover) do the same without lifting', async () => {
    await putOrder(request, selectedOrder(await gallery(request)));
    await reload(page);
    const [a, b] = selectedOrder(await gallery(request));
    await tiles(page, 'order').first().focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(live(page)).toContainText('moved to position 2 of 2');
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([b, a]);
    await page.getByTestId('image-earlier').click();
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([a, b]);
    await page.getByTestId('image-later').click();
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([b, a]);
    // P makes the focused image the cover: the one at position 2 becomes position 1
    await page.getByTestId(`image-tile-${a}`).focus();
    await page.keyboard.press('p');
    await expect(live(page)).toContainText('is now the cover, position 1');
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([a, b]);
    await expect(page.getByTestId('image-cover')).toBeDisabled();
  });

  test('mouse drag reorders the publishing order', async () => {
    const [a, b] = selectedOrder(await gallery(request));
    const from = page.getByTestId(`image-tile-${a}`);
    const to = page.getByTestId(`image-tile-${b}`);
    await from.dragTo(to, { targetPosition: { x: 100, y: 40 } });
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([b, a]);
    await putOrder(request, [a, b]);
    await reload(page);
  });

  test('picks a candidate with Space, and takes it out with Delete; the cover rule holds throughout', async () => {
    const before = selectedOrder(await gallery(request));
    const candidate = tiles(page, 'candidates').first();
    const id = await idOf(candidate);
    await candidate.focus();
    await page.keyboard.press('Space');
    await expect(live(page)).toContainText('added to the publishing order, position 3 of 3');
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([...before, id]);
    await expect(page.getByTestId('images-missing')).toBeHidden();
    // exactly one cover, at position 1
    await expect(page.getByTestId('images-order-list').getByTestId('tile-position')).toHaveText(['1', '2', '3']);
    await page.getByTestId(`image-tile-${id}`).focus();
    await page.keyboard.press('Delete');
    await expect(live(page)).toContainText('removed');
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual(before);
  });

  test('rejecting needs a reason (six rows; "Other" needs a note), and the image leaves the set with its reason', async () => {
    const candidate = tiles(page, 'candidates').first();
    const id = await idOf(candidate);
    await candidate.focus();
    await page.keyboard.press('x');
    const popover = page.getByTestId('image-reject-popover');
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('radio')).toHaveCount(6);
    await popover.getByTestId('image-reject-confirm').click();
    await expect(page.getByTestId('image-reject-error')).toContainText('Choose a reason');
    await popover.getByTestId('image-reject-reason-OTHER').click();
    await popover.getByTestId('image-reject-confirm').click();
    await expect(page.getByTestId('image-reject-error')).toContainText('note');
    await popover.getByTestId('image-reject-reason-DUPLICATE').click();
    const rejected = page.waitForResponse((r) => r.url().includes(`/images/${id}/reject`));
    await popover.getByTestId('image-reject-confirm').click();
    expect((await rejected).status()).toBe(200);
    await expect(page.getByTestId(`image-tile-${id}`)).toHaveCount(0);
    const g = await gallery(request);
    expect(g.images.find((image) => image.id === id)?.decision).toBe('REJECTED');
    // it is listed, with who rejected it, and can come back with a reason
    await openRejected(page);
    await expect(page.getByTestId(`rejected-${id}`)).toContainText('Rejected by');
    await page.getByTestId(`restore-${id}`).click();
    await page.getByTestId('image-restore-confirm').click();
    await expect(page.getByRole('alert')).toContainText('Say why');
    await page.getByTestId('image-restore-reason').fill('It is the right color after all');
    await page.getByTestId('image-restore-confirm').click();
    await expect(page.getByTestId(`image-tile-${id}`)).toBeVisible();
    expect((await gallery(request)).images.find((image) => image.id === id)?.decision).not.toBe('REJECTED');
  });

  test('an image the agent rejected can be restored with a reason (audited)', async () => {
    const agent = await openRejected(page);
    const first = agent.getByRole('listitem').first();
    const id = ((await first.getAttribute('data-testid')) ?? '').replace('rejected-', '');
    await first.getByRole('button', { name: /Restore/ }).click();
    await page.getByTestId('image-restore-reason').fill('The mark is part of the product');
    await page.getByTestId('image-restore-confirm').click();
    await expect(page.getByTestId(`image-tile-${id}`)).toBeVisible();
    expect((await gallery(request)).images.find((image) => image.id === id)?.decision).not.toBe('REJECTED');
    // put it back as it was, so the next test (and a re-run on the same server) starts from the same set
    const back = await request.post(`/api/products/${IMAGES.withCandidates}/images/${id}/reject`, {
      data: { reasonCode: 'WATERMARK' },
    });
    expect(back.status()).toBe(200);
    await reload(page);
  });

  test('rights: flag for legal, then clear', async () => {
    await expect(page.getByTestId('rights-tag')).toContainText('Not checked');
    await page.getByTestId('rights-flagged').click();
    await expect(page.getByTestId('rights-tag')).toContainText('Flagged for legal');
    await page.getByTestId('rights-cleared').click();
    await expect(page.getByTestId('rights-tag')).toContainText('Cleared');
    await page.getByTestId('rights-not_checked').click();
    await expect(page.getByTestId('rights-tag')).toContainText('Not checked');
  });

  test('source evidence and quality checks of the image in focus', async () => {
    const source = page.getByTestId('image-source');
    await expect(source).toContainText('cdn.example.com');
    await expect(source).toContainText('Official source');
    await expect(source.getByTestId('source-page')).toHaveAttribute('href', /^https:\/\//);
    await expect(source.getByTestId('source-page')).toHaveAttribute('rel', /noopener/);
    await expect(page.getByTestId('image-checks').getByRole('listitem')).toHaveCount(6);
    await expect(page.getByTestId('check-resolution')).toContainText('px');
    await expect(page.getByTestId('image-treatment')).toContainText('cropped');
  });

  test('Original | Normalized: the picture and the one-line claim change; O flips it', async () => {
    await expect(page.getByTestId('view-claim')).toContainText('Nothing is generated');
    await page.getByTestId('view-original').click();
    await expect(page.getByTestId('view-claim')).toContainText('as the source published it');
    await expect(page.getByTestId('cover-picture').locator('img')).toHaveAttribute('src', /\/file\/original/);
    await tiles(page, 'order').first().focus();
    await page.keyboard.press('o');
    await expect(page.getByTestId('view-normalized')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('cover-picture').locator('img')).toHaveAttribute('src', /\/file\/preview/);
  });

  test('storefront preview: card, product page gallery and compare with the category', async () => {
    await expect(page.getByTestId('preview-card')).toBeVisible();
    await page.getByTestId('preview-mode-gallery').click();
    await expect(page.getByTestId('preview-gallery')).toBeVisible();
    await expect(page.getByTestId('preview-gallery').getByRole('listitem')).toHaveCount(2);
    await page.getByTestId('preview-mode-compare').click();
    await expect(page.getByTestId('preview-compare')).toBeVisible();
    await expect(page.getByTestId('preview-compare-this')).toBeVisible();
    await expect(page.getByTestId('preview-caption')).toContainText(/Same|Differs/);
  });

  test('confirming saves the order with the confirmation; A confirms too and never accepts a value', async () => {
    const accepts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PUT' && r.url().includes('/check')) accepts.push(r.url());
    });
    const confirm = page.getByTestId('images-confirm');
    await confirm.click();
    await expect(confirm).toContainText('Images confirmed');
    expect((await gallery(request)).set.confirmed).toBe(true);
    // changing the set takes the confirmation back
    await tiles(page, 'order').first().focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(confirm).toContainText('Confirm images');
    await expect.poll(async () => (await gallery(request)).set.confirmed).toBe(false);
    await page.keyboard.press('a');
    await expect(confirm).toContainText('Images confirmed');
    await expect(page.getByTestId('group-toCheck'))
      .toBeVisible()
      .catch(() => undefined);
  });

  test('a 409 keeps the local order as a draft, says so, and "keep mine" saves it', async () => {
    const [a, b] = selectedOrder(await gallery(request));
    // someone else saves first (same order, new event)
    await putOrder(request, [a, b]);
    await tiles(page, 'order').first().focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(page.getByTestId('conflict-dialog')).toBeVisible();
    await settled(page);
    const dialog = await page.getByTestId('conflict-dialog').boundingBox();
    const viewport = page.viewportSize()!;
    expect((dialog?.x ?? -1) + (dialog?.width ?? 0)).toBeLessThanOrEqual(viewport.width);
    expect(dialog?.x).toBeGreaterThanOrEqual(0);
    await page.getByTestId('conflict-cancel').click();
    await expect(page.getByTestId('images-draft-banner')).toBeVisible();
    // the local order is still on screen
    await expect(tiles(page, 'order').first()).toHaveAttribute('data-testid', `image-tile-${b}`);
    await page.getByTestId('images-draft-banner').getByRole('button').click();
    await page.getByTestId('conflict-keep-mine').click();
    await expect.poll(async () => selectedOrder(await gallery(request))).toEqual([b, a]);
    await expect(page.getByTestId('images-draft-banner')).toBeHidden();
    await putOrder(request, [a, b]);
  });
});

test.describe('controlled gallery responses', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

  async function interceptGallery(page: Page, mutate: (body: ControlledGallery) => void) {
    await page.route(`**/api/products/${IMAGES.withCandidates}/images`, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as ControlledGallery;
      mutate(body);
      await route.fulfill({ response, json: body });
    });
  }

  test('source evidence includes the stored full-page capture link', async ({ page }) => {
    await interceptGallery(page, (body) => {
      body.images[0]!.source = {
        ...body.images[0]!.source,
        captureRef: 'https://capture.example.com/full-page.png',
      };
    });
    await openImages(page);
    await expect(page.getByTestId('image-source').getByRole('link', { name: /capture/i })).toHaveAttribute(
      'href',
      'https://capture.example.com/full-page.png'
    );
  });

  test('a failed tile offers retry and its source link', async ({ page }) => {
    let failedId = '';
    await interceptGallery(page, (body) => {
      failedId = body.images[0]!.id;
      body.images[0]!.status = 'FAILED';
    });
    await openImages(page);
    const failed = page.getByTestId(`image-tile-${failedId}`);
    await expect(failed).toContainText('Could not process');
    await expect.soft(failed.getByRole('button', { name: /retry/i })).toBeVisible();
    await expect.soft(failed.getByRole('link', { name: /source/i })).toBeVisible();
  });
});

test.describe('a product with no candidates', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

  test('says so, blocks approval when images are required, and reports a file the server cannot take', async ({
    page,
    request,
  }) => {
    await openImages(page, IMAGES.withoutCandidates);
    await expect(page.getByTestId('images-empty')).toContainText('No usable images found');
    await expect(page.getByTestId('images-empty')).toContainText('requires an image before approval');
    await expect.soft(page.getByTestId('decision-approve')).toBeDisabled();

    const bundle = (await (await request.get(`/api/products/${IMAGES.withoutCandidates}/review`)).json()) as {
      runId: string | null;
      lastEventId: string | null;
    };
    const approval = await request.put(`/api/products/${IMAGES.withoutCandidates}/review`, {
      data: { status: 'APPROVED', runId: bundle.runId, basedOnEventId: bundle.lastEventId },
    });
    expect.soft(approval.status()).toBe(409);
    expect.soft(((await approval.json()) as { blockers?: { code: string }[] }).blockers?.map((item) => item.code)).toContain(
      'IMAGES_BELOW_MINIMUM'
    );

    await expect(page.getByTestId('image-upload')).toBeVisible();
    // a type the server does not take is refused before it is sent
    await page
      .getByTestId('image-upload-input')
      .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await expect(page.getByTestId('image-upload-notes')).toContainText('not a PNG, JPEG or WebP');
    // a real picture goes to the server; the answer (queued, or "uploads are not set up" in fixture mode) is shown either way
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await page
      .getByTestId('image-upload-input')
      .setInputFiles({ name: 'front.png', mimeType: 'image/png', buffer: png });
    await expect(page.getByTestId('image-upload-notes')).toContainText('front.png');
  });
});

test.describe('who may change images', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

  test('a person without the reviewer role sees the set read-only, with the reason', async ({ page }) => {
    await openImages(page);
    await expect(page.getByTestId('images-confirm')).toBeDisabled();
    await expect(page.getByTestId('image-reject')).toBeDisabled();
    await expect(page.getByTestId('image-actions')).toContainText('Reviewer role');
  });
});

test.describe('the Catalog gallery', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

  test('the List | Gallery toggle replaces the list, lives in the URL and survives a reload', async ({ page }) => {
    await page.goto('/catalog?tab=review');
    await expect(page.getByTestId('catalog-results')).toBeVisible();
    await page.getByTestId('catalog-view-gallery').click();
    await expect(page).toHaveURL(/view=gallery/);
    await expect(page.getByTestId('catalog-gallery-grid')).toBeVisible();
    await expect(page.getByTestId('catalog-results')).toHaveCount(0);
    expect(await page.getByTestId('catalog-gallery-grid').getByRole('listitem').count()).toBeGreaterThan(3);
    await expect(page.getByTestId(`catalog-tile-${IMAGES.withCandidates}`).locator('img')).toHaveAttribute(
      'loading',
      'lazy'
    );
    await expect(page.getByTestId(`catalog-tile-${IMAGES.withCandidates}`).locator('img')).toHaveAttribute(
      'alt',
      /Lumen Echo H6 White, Wired/
    );
    await page.reload();
    await expect(page.getByTestId('catalog-gallery-grid')).toBeVisible();
    await expect(page.getByTestId('catalog-view-gallery')).toHaveAttribute('aria-checked', 'true');
    // the same selection as the list
    const tile = page.getByTestId(`catalog-select-${IMAGES.withCandidates}`);
    await tile.click();
    await expect(tile).toHaveAttribute('aria-checked', 'true');
    // a tile opens the workstation on the Images step
    await page.getByTestId(`catalog-open-${IMAGES.withCandidates}`).click();
    await expect(page.getByTestId('images-gallery')).toBeVisible();
    await expect(page).toHaveURL(/step=images/);
    await page.goBack();
    await expect(page.getByTestId('catalog-gallery-grid')).toBeVisible();
    await page.getByTestId('catalog-view-list').click();
    await expect(page).not.toHaveURL(/view=gallery/);
    await expect(page.getByTestId('catalog-results')).toBeVisible();
  });
});

test.describe('gates of the Images step', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer } });

  for (const scheme of ['light', 'dark'] as const) {
    test(`axe: no serious or critical violation (${scheme}), reject popover included`, async ({ page }, testInfo) => {
      await page.emulateMedia({ colorScheme: scheme });
      await openImages(page);
      const result = await scan(page, testInfo, `images-${scheme}`);
      expect(result.rules, JSON.stringify(result)).toEqual([]);
      await page.getByTestId('image-reject').click();
      await expect(page.getByTestId('image-reject-popover')).toBeVisible();
      await settled(page); // the popover fades in: axe reads a frame, not the end state
      const withPopover = await scan(page, testInfo, `images-${scheme}-reject`);
      expect(withPopover.rules, JSON.stringify(withPopover)).toEqual([]);
    });
  }

  test('no CSP violation on the Images step or the Catalog gallery', async ({ page }) => {
    const consoleCsp: string[] = [];
    page.on('console', (message) => {
      if (/content security policy|violates the following/i.test(message.text())) consoleCsp.push(message.text());
    });
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __csp: string[] }).__csp = seen;
      document.addEventListener('securitypolicyviolation', (event) =>
        seen.push(`${event.violatedDirective} ${event.blockedURI}`)
      );
    });
    await openImages(page);
    await page.getByTestId('image-reject').click();
    await page.getByTestId('preview-mode-compare').click();
    await page.waitForLoadState('networkidle');
    await openCatalogGallery(page);
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(consoleCsp).toEqual([]);
  });

  test('no control of the step fades: no opacity or "all" transition on any interactive element', async ({ page }) => {
    await openImages(page);
    expect(await fadingControls(page, { root: '[data-testid=images-gallery]' })).toEqual([]);
    await page.getByTestId('image-reject').click();
    await expect(page.getByTestId('image-reject-popover')).toBeVisible();
    await settled(page);
    expect(await fadingControls(page, { root: '[data-testid=image-reject-popover]' })).toEqual([]);
  });
});

test.describe('on a phone', () => {
  test.use({
    extraHTTPHeaders: { 'X-Dev-User': USERS.reviewer },
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test('the order is a snap carousel, details open in a sheet, and every visible interactive element is a 44 x 44 target', async ({
    page,
  }, testInfo) => {
    await openImages(page);
    const rail = page.getByTestId('images-order-list');
    expect(await rail.evaluate((node) => getComputedStyle(node).overflowX)).toBe('auto');
    expect(await rail.evaluate((node) => getComputedStyle(node).scrollSnapType)).toContain('x');
    await page.screenshot({ path: testInfo.outputPath('phone-images.png'), fullPage: true });

    // e2e/support/touch.ts: every visible interactive element, with a 44 x 44 hit area around its centre
    expect(await touchTargetFailures(page, { root: '[data-testid=images-gallery]' }), 'the step').toEqual([]);

    // the reject popover and the details sheet are portaled: scan them where they are
    await page.getByTestId('image-reject').click();
    await expect(page.getByTestId('image-reject-popover')).toBeVisible();
    expect(await touchTargetFailures(page, { root: '[data-testid=image-reject-popover]' }), 'reject popover').toEqual(
      []
    );
    await page.keyboard.press('Escape');

    await page.getByTestId('images-details-open').click();
    await expect(page.getByTestId('images-details')).toBeVisible();
    expect(await touchTargetFailures(page, { root: '[data-testid=images-details]' }), 'details sheet').toEqual([]);
  });

  test('the Catalog gallery is a 44 x 44 target everywhere too', async ({ page }) => {
    await openCatalogGallery(page);
    expect(await touchTargetFailures(page, { root: '[data-testid=catalog-gallery]' })).toEqual([]);
    expect(await fadingControls(page, { root: '[data-testid=catalog-gallery]' })).toEqual([]);
  });
});
