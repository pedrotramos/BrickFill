import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { openProduct } from '../support/review';
import { fadingControls, touchTargetFailures } from '../support/touch';

/**
 * The enrichment confirmation and the Runs screen (FE-3), against fixture mode with the dispatcher off: a confirmed
 * request is only queued, no job is started and nothing reaches a workspace. Every test that confirms spends a product
 * of its own; the others only look, so the order below never depends on what an earlier test left behind.
 */

// the three products the fixture never enriched, and one that is enriching now (server/dev/seed/dataset.ts)
const NEVER = {
  include: '7900000002031',
  cancelPath: '7900000002024',
  staleA: '7900000002017',
  staleB: '7900000002031',
};
const REVIEWED = '7900000000112';
// reviewed products the looking-only tests open (their button reads "Enrich again")
const LOOK = { language: '7900000000143', csp: '7900000000174' };
const FIXTURE_RUN = { open: '2', finished: '1' };
// the product the fixture's open run is enriching now (its first product)
const FIXTURE_ENRICHING = 'KESTREL WHIRL B4';

// Reads are limited to 300 a minute per person, so the work is shared between two people: the requester (20 products a
// day) for the tests that look, and an admin (no daily limit, may cancel any run) for the ones that queue and cancel.
test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

// The queued requests these tests make are cancelled at the end, so the products they took go back to "never enriched"
// for the specs that run after this file.
test.afterAll(async () => {
  const api = await playwrightRequest.newContext({
    baseURL: test.info().project.use.baseURL,
    extraHTTPHeaders: { 'X-Dev-User': USERS.admin },
  });
  const listed = await api.get('/api/runs');
  const runs = ((await listed.json()) as { runs: { id: string; state: string }[] }).runs;
  for (const run of runs) {
    if (run.id !== FIXTURE_RUN.open && (run.state === 'QUEUED' || run.state === 'RUNNING')) {
      await api.post(`/api/runs/${run.id}/cancel`, { data: {} });
    }
  }
  await api.dispose();
});
test.describe.configure({ mode: 'serial' });

/*
 * Reads are limited to 300 a minute per address (server/security/rate-limit.ts, the fixture has one address). This file
 * opens many pages, so it keeps its own account of the reads it makes and, before a test that could overdraw it, waits
 * until the bucket has refilled enough (condition-based, no fixed sleeps). The server of these specs is its own process
 * (playwright.config.ts), so nothing else draws on this bucket.
 */
const READ_LIMIT = 300;
const READS_PER_SECOND = READ_LIMIT / 60;
const HEADROOM = 70; // the most reads one test makes, with room
let tokens = READ_LIMIT;
let counted = Date.now();

function refill() {
  const now = Date.now();
  tokens = Math.min(READ_LIMIT, tokens + ((now - counted) / 1000) * READS_PER_SECOND);
  counted = now;
}

/** Counts the reads a page makes against the bucket (every page of this file goes through here or `newPageAs`). */
function countReads(page: Page): void {
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname.startsWith('/api/')) {
      refill();
      tokens -= 1;
    }
  });
}

test.beforeEach(async ({ page }) => {
  await expect
    .poll(
      () => {
        refill();
        return tokens;
      },
      { message: 'waiting for the read bucket to refill', timeout: 45_000, intervals: [500] }
    )
    .toBeGreaterThanOrEqual(HEADROOM);
  countReads(page);
});

/** Waits for every running animation (the dialog fades and zooms in) so axe never measures a half-faded frame. */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // a spinner never finishes; everything that does is waited for
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined))
    )
  );
}

function watchPosts(page: Page, pattern: RegExp): { urls: string[]; bodies: unknown[] } {
  const seen = { urls: [] as string[], bodies: [] as unknown[] };
  page.on('request', (request) => {
    if (request.method() === 'POST' && pattern.test(request.url())) {
      seen.urls.push(request.url());
      seen.bodies.push(request.postDataJSON() as unknown);
    }
  });
  return seen;
}

async function openFromProduct(page: Page, ean: string): Promise<void> {
  await page.goto(`/review/${ean}`);
  await page.getByTestId('enrich-product-button').first().click();
  await expect(page.getByTestId('enrich-dialog')).toBeVisible();
  await expect(page.getByTestId('enrich-cost')).toBeVisible();
}

async function openFromCatalog(page: Page, query: string, eans: string[]): Promise<void> {
  await page.goto(`/catalog?${query}`);
  // the catalog draws a table and a card list; only one of them is visible at a width
  for (const ean of eans) await page.locator(`[data-testid="catalog-select-${ean}"]:visible`).check();
  await page.getByTestId('catalog-enrich').click();
  await expect(page.getByTestId('enrich-dialog')).toBeVisible();
  await expect(page.getByTestId('enrich-cost')).toBeVisible();
}

async function requestsOf(request: APIRequestContext, ean: string): Promise<{ id: string; state: string }[]> {
  const response = await request.get(`/api/enrichment/requests?ean=${ean}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { requests: { id: string; state: string }[] }).requests;
}

test.describe('as a requester with a daily limit', () => {
  test('the confirmation says what runs, what it costs and the limits, starts on the title and spends nothing', async ({
    page,
  }, testInfo) => {
    const posts = watchPosts(page, /\/api\/enrichment\/requests$/);
    await openFromProduct(page, NEVER.staleA);

    // focus is on the title, not on the primary button: a stray Enter cannot spend credits
    await expect(page.getByTestId('enrich-dialog-title')).toBeFocused();
    await expect(page.getByTestId('enrich-dialog-title')).toHaveText('Enrich 1 product');
    await expect(page.getByTestId('enrich-nothing-spent')).toContainText('Nothing is spent until you confirm');
    await page.keyboard.press('Enter');
    // let two frames pass: whatever Enter was going to do would have happened by then
    await page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    );
    await expect(page.getByTestId('enrich-dialog-title')).toBeFocused();
    expect(posts.urls, 'Enter on the title confirmed nothing').toEqual([]);

    await expect(page.getByTestId('enrich-will-run-count')).toHaveText('Will run · 1');
    await expect(page.getByTestId('enrich-never-enriched')).toContainText('1 never enriched');
    // the cost: a range with the median, per product, where the figures come from
    await expect(page.getByTestId('enrich-credits-range')).toHaveText(/^\d+ to \d+$/);
    await expect(page.getByTestId('enrich-credits-median')).toHaveText(/^median \d+$/);
    await expect(page.getByTestId('enrich-basis')).toBeVisible();
    await expect(page.getByTestId('enrich-time')).toContainText('minute');
    await expect(page.getByTestId('enrich-daily')).toContainText(/\d+ of 20 products used today/);
    await expect(page.getByTestId('enrich-budget')).toContainText(/of 2,000 credits this month/);
    await expect(page.getByTestId('enrich-rules')).toBeVisible();
    await expect(page.getByTestId('enrich-images-checkbox')).toBeChecked();
    // the primary carries the count; there is no "OK"
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 1 product');
    await expect(page.getByTestId('enrich-confirm')).toBeEnabled();
    await testInfo.attach('confirmation-light.png', { body: await page.screenshot(), contentType: 'image/png' });

    await settled(page);

    const light = await scan(page, testInfo, 'enrichment-dialog-light');
    expect({ serious: light.serious, critical: light.critical, rules: light.rules }).toEqual({
      serious: 0,
      critical: 0,
      rules: [],
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    // the dialog is dark once its own background is no longer the light one
    await expect
      .poll(() => page.getByTestId('enrich-dialog').evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe('rgb(255, 255, 255)');
    await settled(page);
    const dark = await scan(page, testInfo, 'enrichment-dialog-dark');
    expect({ serious: dark.serious, critical: dark.critical, rules: dark.rules }).toEqual({
      serious: 0,
      critical: 0,
      rules: [],
    });
    await testInfo.attach('confirmation-dark.png', { body: await page.screenshot(), contentType: 'image/png' });
    await page.emulateMedia({ colorScheme: 'light' });

    // Escape and Cancel both leave without spending
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    await page.getByTestId('enrich-product-button').first().click();
    await page.getByTestId('enrich-cancel').click();
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    expect(posts.urls).toEqual([]);
    expect(await requestsOf(page.request, NEVER.staleA)).toEqual([]);
  });

  test('over the daily limit the button is off with its reason until the person reduces to what fits', async ({
    page,
  }, testInfo) => {
    const posts = watchPosts(page, /\/api\/enrichment\/requests$/);
    await page.goto('/catalog?tab=review');
    await page.getByTestId('catalog-select-page').check();
    await page.getByTestId('catalog-enrich').click();
    await expect(page.getByTestId('enrich-cost')).toBeVisible();

    const reason = page.getByTestId('enrich-limit-reason');
    await expect(reason).toContainText("Your daily limit leaves room for 20 of these; 30 don't fit.");
    await expect(page.getByTestId('enrich-confirm')).toBeDisabled();
    await expect(page.getByTestId('enrich-reduce')).toHaveText('Reduce to what fits (20)');
    await expect(page.getByTestId('enrich-skip-USER_LIMIT')).toContainText('30 are over your daily limit');
    await testInfo.attach('over-limit.png', { body: await page.screenshot(), contentType: 'image/png' });
    await settled(page);
    const axe = await scan(page, testInfo, 'enrichment-dialog-over-limit');
    expect({ serious: axe.serious, critical: axe.critical }).toEqual({ serious: 0, critical: 0 });

    await page.getByTestId('enrich-reduce').click();
    await expect(page.getByTestId('enrich-confirm')).toBeEnabled();
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 20 products');
    await expect(reason).toContainText('Reduced to what fits: 20');
    await page.getByTestId('enrich-cancel').click();
    expect(posts.urls, 'reducing is not confirming').toEqual([]);
  });
});

// before any test confirms: the failed products of the fixture run are products the fixture never enriched
test.describe('as an admin, reading the exceptions', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('exceptions are grouped by code with a plain sentence; retrying goes through the confirmation with the cost', async ({
    page,
  }, testInfo) => {
    const posts = watchPosts(page, /\/api\/enrichment\/requests$/);
    await page.goto('/runs');
    const blank = page.getByTestId('exception-BLANK_SCREENSHOT');
    await expect(blank).toContainText('The page opened blank');
    await expect(page.getByTestId('exception-NO_SOURCES_FOUND')).toContainText(
      'No sources were found for this product'
    );
    await expect(page.getByTestId('exception-attach-NO_SOURCES_FOUND')).toBeVisible();
    const retry = page.getByTestId('exception-retry-BLANK_SCREENSHOT');
    await expect(retry).toHaveText('Retry 1 · 1 credit');
    await retry.click();

    const dialog = page.getByTestId('enrich-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('enrich-cost')).toBeVisible();
    await expect(page.getByTestId('enrich-dialog-title')).toHaveText('Retry 1 failed product');
    await expect(page.getByTestId('enrich-dialog-title')).toBeFocused();
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 1 product');
    await testInfo.attach('retry.png', { body: await page.screenshot(), contentType: 'image/png' });
    await page.getByTestId('enrich-cancel').click();
    expect(posts.urls, 'the retry spends nothing until it is confirmed').toEqual([]);
  });
});

/** Goes to a page and waits until the person's capabilities have been read, so "nothing is offered" is not just "not yet". */
async function gotoKnowingMe(page: Page, path: string): Promise<void> {
  const known = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/me');
  await page.goto(path);
  await known;
}

test.describe('who is offered the enrich actions', () => {
  // Without enrich.request there is no button at all: not disabled, not explained (the server refuses it anyway).
  // Reads are limited per address, so each person is looked at where it matters: the reviewer on all three entry points,
  // the others on Runs (retry, cancel) and, for the rules editor, on the product page; that the requester and the admin
  // are offered the product button and the catalog action is what the other tests of this file click.
  const OFFERED = { reviewer: false, requester: true, admin: true } as const;

  for (const [user, offered] of Object.entries(OFFERED)) {
    test(`${user}: ${offered ? 'is' : 'is not'} offered retry and cancel on Runs${offered ? '' : ', the product and the catalog'}`, async ({
      browser,
    }) => {
      const context = await browser.newContext({ extraHTTPHeaders: { 'X-Dev-User': user } });
      const page = await context.newPage();
      countReads(page);
      if (!offered) {
        await gotoKnowingMe(page, `/review/${LOOK.language}`);
        await expect(page.getByTestId('decision-bar')).toBeVisible();
        await expect(page.getByTestId('enrich-product-button')).toHaveCount(0);

        await gotoKnowingMe(page, '/catalog');
        await page.locator('[data-testid^="catalog-select-79"]:visible').first().check();
        await expect(page.getByTestId('catalog-enrich')).toHaveCount(0);
      }
      await gotoKnowingMe(page, '/runs');
      await expect(page.getByTestId('exception-BLANK_SCREENSHOT')).toBeVisible();
      await expect(page.getByTestId('exception-retry-BLANK_SCREENSHOT')).toHaveCount(offered ? 1 : 0);
      // the fixture run belongs to the requester: the requester and an admin (enrich.cancel.any) may cancel it
      await expect(page.getByTestId(`run-cancel-${FIXTURE_RUN.open}`)).toHaveCount(offered ? 1 : 0);
      await context.close();
    });
  }

  test('a rules editor (read and rules.edit only) is offered none of it', async ({ page }) => {
    await page.route('**/api/me', async (route) => {
      const response = await route.fetch();
      const me = (await response.json()) as Record<string, unknown>;
      await route.fulfill({
        response,
        json: {
          ...me,
          roles: ['RULES_EDITOR'],
          capabilities: ['catalog.read', 'audit.read', 'runs.read', 'rules.edit'],
        },
      });
    });
    await gotoKnowingMe(page, `/review/${LOOK.language}`);
    await expect(page.getByTestId('decision-bar')).toBeVisible();
    await expect(page.getByTestId('enrich-product-button')).toHaveCount(0);
    await gotoKnowingMe(page, '/runs');
    await expect(page.getByTestId('exception-BLANK_SCREENSHOT')).toBeVisible();
    await expect(page.getByTestId('exception-retry-BLANK_SCREENSHOT')).toHaveCount(0);
    await expect(page.getByTestId(`run-cancel-${FIXTURE_RUN.open}`)).toHaveCount(0);
  });
});

test.describe('as an admin, reading the skipped', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('skipped products are grouped by a plain reason, each with its products one click away', async ({ page }) => {
    // the server's plan, with two products it skipped for other reasons added: the dialog must say why for each
    await page.route('**/api/enrichment/plan', async (route) => {
      const response = await route.fetch();
      const plan = (await response.json()) as { skipped: unknown[] };
      plan.skipped.push(
        { ean: '7900000002048', title: 'KESTREL WHIRL B4', reason: 'ALREADY_OPEN' },
        { ean: '7900000009999', title: null, reason: 'NOT_FOUND' },
        { ean: '7900000008888', title: null, reason: 'A_REASON_FROM_THE_FUTURE' }
      );
      await route.fulfill({ response, json: plan });
    });
    await openFromProduct(page, NEVER.staleA);
    await expect(page.getByTestId('enrich-skipped')).toContainText('Skipped · 3');
    await expect(page.getByTestId('enrich-skip-ALREADY_OPEN')).toContainText('1 is already being enriched');
    await expect(page.getByTestId('enrich-skip-NOT_FOUND')).toContainText('1 is not in the catalog any more');
    await expect(page.getByTestId('enrich-skip-A_REASON_FROM_THE_FUTURE')).toContainText('1 was skipped');
    await page.getByTestId('enrich-skip-list-ALREADY_OPEN-toggle').click();
    await expect(page.getByTestId('enrich-skip-list-ALREADY_OPEN')).toContainText('KESTREL WHIRL B4');
    // what is skipped never changes what the button says
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 1 product');
  });
});

test('reviewed products reopen their review: said plainly, and the person can leave them out', async ({ page }) => {
  await openFromCatalog(page, 'q=kestrel', [NEVER.include, REVIEWED]);
  await expect(page.getByTestId('enrich-will-run-count')).toHaveText('Will run · 2');
  await expect(page.getByTestId('enrich-never-enriched')).toContainText('1 never enriched');
  const reopens = page.getByTestId('enrich-reopens');
  await expect(reopens).toContainText('Already reviewed · 1');
  await expect(reopens).toContainText('reopens its review. The published version stays live.');
  const before = await page.getByTestId('enrich-credits-median').innerText();

  await page.getByTestId('enrich-reopens-include').uncheck();
  await expect(page.getByTestId('enrich-will-run-count')).toHaveText('Will run · 1');
  await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 1 product');
  expect(await page.getByTestId('enrich-credits-median').innerText()).not.toBe(before);

  await page.getByTestId('enrich-reopens-include').check();
  await expect(page.getByTestId('enrich-will-run-count')).toHaveText('Will run · 2');
  await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 2 products');
});

test('a plan that cannot be prepared shows an error and a retry, never partial numbers', async ({ page }) => {
  let fail = true;
  await page.route('**/api/enrichment/plan', async (route) => {
    if (fail) await route.fulfill({ status: 500, json: { code: 'ENRICHMENT_PLAN_FAILED', error: 'x' } });
    else await route.continue();
  });
  await page.goto(`/review/${NEVER.staleA}`);
  await page.getByTestId('enrich-product-button').first().click();
  await expect(page.getByTestId('enrich-error')).toContainText('The enrichment plan could not be prepared');
  await expect(page.getByTestId('enrich-cost')).toHaveCount(0);
  await expect(page.getByTestId('enrich-confirm')).toBeDisabled();
  fail = false;
  await page.getByTestId('enrich-retry-plan').click();
  await expect(page.getByTestId('enrich-cost')).toBeVisible();
  await expect(page.getByTestId('enrich-confirm')).toBeEnabled();
});

test.describe('as an admin, who queues and cancels', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('confirming queues one request; sending the same confirmation again returns the first instead of a second', async ({
    page,
    request,
  }, testInfo) => {
    const posts = watchPosts(page, /\/api\/enrichment\/requests$/);
    let first = true;
    await page.route('**/api/enrichment/requests', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (first) {
        first = false;
        // the server gets it and queues it, but the answer never reaches the page: the person cannot know
        await route.fetch();
        return route.abort('connectionreset');
      }
      return route.continue();
    });
    await openFromProduct(page, NEVER.cancelPath);
    await page.getByTestId('enrich-confirm').click();
    await expect(page.getByTestId('enrich-submit-error')).toBeVisible();
    await expect(page.getByTestId('enrich-dialog')).toBeVisible();

    await page.getByTestId('enrich-confirm').click();
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    expect(posts.bodies).toHaveLength(2);
    const [a, b] = posts.bodies as { planId: string; idempotencyKey: string; collectImages: boolean }[];
    expect(b!.idempotencyKey, 'the retry reuses the key of this confirmation').toBe(a!.idempotencyKey);
    expect(b!.planId).toBe(a!.planId);
    expect(Object.keys(a!).sort()).toEqual(['collectImages', 'idempotencyKey', 'planId']);
    const queued = await requestsOf(request, NEVER.cancelPath);
    expect(queued, 'one request, not two').toHaveLength(1);
    // confirming lands on the run that was queued
    await expect(page).toHaveURL(new RegExp(`/runs/${queued[0]!.id}$`));
    await expect(page.getByTestId(`receipt-item-${NEVER.cancelPath}`)).toBeVisible();
    await testInfo.attach('queued.png', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('a plan that went stale refreshes itself, says what moved and spends nothing until confirmed again', async ({
    page,
    request,
  }, testInfo) => {
    await openFromCatalog(page, 'q=kestrel', [NEVER.staleA, NEVER.staleB]);
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 2 products');

    // meanwhile somebody else enriches one of the two
    const plan = await request.post('/api/enrichment/plan', { data: { eans: [NEVER.staleB] } });
    expect(plan.status()).toBe(200);
    const planned = (await plan.json()) as { planId: string };
    const taken = await request.post('/api/enrichment/requests', {
      data: { planId: planned.planId, idempotencyKey: `e2e-other-${Date.now()}`, collectImages: false },
    });
    expect(taken.status()).toBe(202);

    await page.getByTestId('enrich-confirm').click();
    const stale = page.getByTestId('enrich-stale');
    await expect(stale).toBeVisible();
    await expect(stale).toContainText('The plan changed while you were reading it');
    await expect(page.getByTestId('enrich-stale-changes')).toContainText('is now: already being enriched');
    await expect(page.getByTestId('enrich-dialog')).toBeVisible();
    await expect(page.getByTestId('enrich-will-run-count')).toHaveText('Will run · 1');
    await expect(page.getByTestId('enrich-skip-ALREADY_OPEN')).toBeVisible();
    await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 1 product');
    expect(await requestsOf(request, NEVER.staleA), 'the 409 queued nothing').toEqual([]);
    await testInfo.attach('stale.png', { body: await page.screenshot(), contentType: 'image/png' });

    await page.getByTestId('enrich-confirm').click();
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    expect(await requestsOf(request, NEVER.staleA)).toHaveLength(1);
  });

  test('the Runs tracker shows four stages in words, the credits so far and a cancel that says credits are not refunded', async ({
    page,
  }, testInfo) => {
    const posts = watchPosts(page, /\/api\/runs\/\d+\/cancel$/);
    await page.goto('/runs');
    const tracker = page.getByTestId(`run-tracker-${FIXTURE_RUN.open}`);
    await expect(tracker).toBeVisible();
    const stages = tracker.getByTestId('run-stages').getByRole('listitem');
    await expect(stages).toHaveCount(4);
    await expect(stages.nth(0)).toContainText('Research');
    await expect(stages.nth(1)).toContainText('Capture');
    await expect(stages.nth(2)).toContainText('Writing');
    await expect(stages.nth(3)).toContainText('Verification');
    // the fixture run is at stage 3 of 4: the stage is said in text, not just drawn
    await expect(tracker.getByTestId('run-stage-WRITE')).toHaveAttribute('data-status', 'current');
    await expect(tracker.getByTestId('run-stage-WRITE')).toContainText('in progress');
    await expect(tracker.getByTestId('run-stage-SEARCH')).toContainText('done');
    await expect(tracker.getByTestId('run-stage-VERIFY')).toContainText('not started');
    await expect(page.getByTestId(`run-step-${FIXTURE_RUN.open}`)).toHaveText('Stage 3 of 4: Writing');
    await expect(tracker).toContainText('Credits 24 of about 32 estimated');
    // the card names the run's products (name or GTIN), not only how many there are
    await expect(tracker.getByTestId(`run-preview-${FIXTURE_RUN.open}`)).toContainText(FIXTURE_ENRICHING);

    await page.getByTestId(`run-cancel-${FIXTURE_RUN.open}`).click();
    await expect(page.getByTestId('run-cancel-dialog')).toContainText('Credits already spent are not refunded.');
    await page.getByRole('button', { name: 'Keep running' }).click();
    await expect(page.getByTestId('run-cancel-dialog')).toBeHidden();
    expect(posts.urls, 'keeping the run cancels nothing').toEqual([]);
    await testInfo.attach('runs.png', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    const axe = await scan(page, testInfo, 'runs');
    expect({ serious: axe.serious, critical: axe.critical, rules: axe.rules }).toEqual({
      serious: 0,
      critical: 0,
      rules: [],
    });
  });

  test('a finished run keeps a receipt: estimated against actual credits, per product, always listed', async ({
    page,
  }, testInfo) => {
    await page.goto(`/runs/${FIXTURE_RUN.finished}`);
    const receipt = page.getByTestId('run-receipt');
    await expect(receipt).toBeVisible();
    await expect(page.getByTestId('receipt-estimated')).toHaveText('32');
    await expect(page.getByTestId('receipt-actual')).toHaveText('22');
    await expect(page.getByTestId('receipt-delta')).toContainText('10');
    await expect(receipt).toContainText('10 credits less than estimated');
    // the products are listed without opening anything
    await expect(page.getByTestId('run-receipt-toggle')).toHaveCount(0);
    await expect(page.getByTestId('run-receipt-items').getByRole('row')).toHaveCount(5);
    await testInfo.attach('receipt.png', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    const axe = await scan(page, testInfo, 'run-detail');
    expect({ serious: axe.serious, critical: axe.critical, rules: axe.rules }).toEqual({
      serious: 0,
      critical: 0,
      rules: [],
    });

    await page.goto('/runs/999999');
    await expect(page.getByTestId('runs-not-found')).toBeVisible();
  });

  test('cancelling a run says so once, however many times the list is read again', async ({ page, request }) => {
    const queued = await requestsOf(request, NEVER.cancelPath);
    const id = queued[0]!.id;
    const posts = watchPosts(page, /\/api\/runs\/\d+\/cancel$/);
    await page.clock.install();
    let polls = 0;
    page.on('response', (response) => {
      if (/\/api\/runs(\?|$)/.test(response.url()) && response.request().method() === 'GET') polls += 1;
    });
    await page.goto('/runs');
    await expect(page.getByTestId(`run-step-${id}`)).toHaveText('Waiting to start');
    await page.getByTestId(`run-cancel-${id}`).click();
    await page.getByTestId('run-cancel-confirm').click();
    await expect(page.getByTestId(`runs-notice-${id}`)).toBeVisible();
    await expect(page.getByTestId(`run-tracker-${id}`)).toHaveCount(0);
    expect(posts.urls).toHaveLength(1);
    // the fixture run keeps the screen reading every few seconds; the notice must not come back or multiply
    const before = polls;
    await page.clock.runFor(11_000);
    await expect.poll(() => polls, { message: 'the list was read again twice' }).toBeGreaterThanOrEqual(before + 2);
    await expect(page.getByTestId(`runs-notice-${id}`)).toHaveCount(1);
    await expect(page.getByTestId('runs-notices').getByRole('link', { name: `Run ${id}` })).toHaveCount(1);
  });
});

test('every in-progress card names its products, however many runs are open', async ({ page }) => {
  const OPEN = 10; // more than the cap on finished runs read for the exception list
  const now = new Date().toISOString();
  const run = (id: number) => ({
    id: String(id),
    source: 'USER',
    requestedBy: 'rui.requester@fixture.example',
    requestedAt: now,
    state: 'RUNNING',
    collectImages: false,
    counts: { total: 1, queued: 0, running: 1, succeeded: 0, failed: 0, cancelled: 0 },
    creditsEstimated: 8,
    creditsActual: null,
    startedAt: now,
    finishedAt: null,
  });
  const ids = Array.from({ length: OPEN }, (_, index) => 500 + index);
  await page.route(/\/api\/runs(\?.*)?$/, (route) => route.fulfill({ json: { runs: ids.map(run) } }));
  await page.route(/\/api\/runs\/\d+$/, (route) => {
    const id = Number(new URL(route.request().url()).pathname.split('/').pop());
    return route.fulfill({
      json: {
        ...run(id),
        items: [
          {
            ean: `79000000${id}00`,
            title: `Preview product ${id}`,
            stage: 'SEARCH',
            state: 'RUNNING',
            errorCode: null,
            creditsEstimated: 8,
            creditsActual: null,
            durationMs: null,
            jobRunUrl: null,
            attempt: 1,
            cancelRequested: false,
            stalled: false,
          },
        ],
      },
    });
  });
  await page.goto('/runs');
  for (const id of ids) {
    await expect(page.getByTestId(`run-preview-${id}`), `run ${id} names its product`).toContainText(
      `Preview product ${id}`
    );
  }
  await page.unroute(/\/api\/runs\/\d+$/);
  await page.unroute(/\/api\/runs(\?.*)?$/);
});

for (const open of [false, true]) {
  test(`the screen ${open ? 'reads again while' : 'stops reading when no'} run is open`, async ({ page }) => {
    const run = (state: string, running: number) => ({
      id: '77',
      source: 'USER',
      requestedBy: 'rui.requester@fixture.example',
      requestedAt: new Date().toISOString(),
      state,
      collectImages: true,
      counts: { total: 1, queued: 0, running, succeeded: running ? 0 : 1, failed: 0, cancelled: 0 },
      creditsEstimated: 8,
      creditsActual: 8,
      startedAt: new Date().toISOString(),
      finishedAt: running ? null : new Date().toISOString(),
    });
    const detail = (state: string, running: number) => ({
      ...run(state, running),
      items: [
        {
          ean: '7900000002048',
          title: 'KESTREL WHIRL B4',
          stage: running ? 'CAPTURE' : 'DONE',
          state: running ? 'RUNNING' : 'SUCCEEDED',
          errorCode: null,
          creditsEstimated: 8,
          creditsActual: 8,
          durationMs: 1000,
          jobRunUrl: null,
          attempt: 1,
          cancelRequested: false,
          stalled: false,
        },
      ],
    });
    {
      let reads = 0;
      await page.route(/\/api\/runs(\?.*)?$/, async (route) => {
        reads += 1;
        await route.fulfill({ json: { runs: [run(open ? 'RUNNING' : 'SUCCEEDED', open ? 1 : 0)] } });
      });
      await page.route(/\/api\/runs\/77$/, (route) =>
        route.fulfill({ json: detail(open ? 'RUNNING' : 'SUCCEEDED', open ? 1 : 0) })
      );
      await page.clock.install();
      await page.goto('/runs');
      await expect(page.getByTestId('page-runs')).toBeVisible();
      await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
      const afterFirst = reads;
      await page.clock.runFor(6_500); // more than one reading interval
      if (open) await expect.poll(() => reads, { message: 'an open run is read again' }).toBeGreaterThan(afterFirst);
      else expect(reads, 'nothing open: no more reads').toBe(afterFirst);
      await page.unroute(/\/api\/runs(\?.*)?$/);
    }
  });
}

test.describe('as an admin, under the CSP', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test('the confirmation and the runs raise no CSP violation and no button animates its opacity', async ({ page }) => {
    const consoleCsp: string[] = [];
    page.on('console', (message) => {
      if (/content security policy|violates the following/i.test(message.text())) consoleCsp.push(message.text());
    });
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __csp: string[] }).__csp = seen;
      document.addEventListener('securitypolicyviolation', (event) => {
        seen.push(`${event.violatedDirective} blocked ${event.blockedURI || '(inline/eval)'}`);
      });
    });
    await openFromProduct(page, LOOK.csp);
    expect(await fadingControls(page, { root: '[data-testid="enrich-dialog"]' }), 'controls that fade').toEqual([]);
    await page.getByTestId('enrich-cancel').click();
    await page.goto('/runs');
    await expect(page.getByTestId('page-runs')).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(consoleCsp).toEqual([]);
  });
});

test.describe('as an admin, in other languages', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  for (const [language, title, runs, confirm] of [
    ['pt-BR', 'Enriquecer 1 produto', 'Execuções', 'Enriquecer 1 produto'],
    ['es', 'Enriquecer 1 producto', 'Ejecuciones', 'Enriquecer 1 producto'],
  ] as const) {
    test(`the confirmation and Runs speak ${language}`, async ({ page }) => {
      await page.addInitScript((value) => window.localStorage.setItem('brickfill.language', value), language);
      await openFromProduct(page, LOOK.language);
      await expect(page.getByTestId('enrich-dialog-title')).toHaveText(title);
      await expect(page.getByTestId('enrich-confirm')).toHaveText(confirm);
      await expect(page.getByTestId('enrich-nothing-spent')).not.toContainText('Nothing is spent');
      await page.getByTestId('enrich-cancel').click();
      await page.goto('/runs');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(runs);
      await expect(page.getByTestId(`run-step-${FIXTURE_RUN.open}`)).not.toContainText('Stage 3 of 4');
    });
  }
});

test.describe('as an admin, on a phone and by keyboard', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  test.describe('on a phone (coarse pointer)', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('every visible control of the confirmation and of Runs is a 44px target, and nothing scrolls sideways', async ({
      page,
    }, testInfo) => {
      await openFromCatalog(page, 'q=kestrel', [NEVER.cancelPath, REVIEWED]);
      await page.getByTestId('enrich-reopens-list-toggle').click();
      expect(await touchTargetFailures(page, { root: '[data-testid="enrich-dialog"]' }), 'dialog targets').toEqual([]);
      expect(
        await fadingControls(page, { root: '[data-testid="enrich-dialog"]' }),
        'dialog controls that fade'
      ).toEqual([]);
      const overflow = await page
        .getByTestId('enrich-dialog')
        .evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(overflow, 'no sideways scroll in the dialog').toBeLessThanOrEqual(0);
      await testInfo.attach('confirmation-phone.png', { body: await page.screenshot(), contentType: 'image/png' });
      await page.getByTestId('enrich-cancel').click();

      await page.goto('/runs');
      await expect(page.getByTestId('exception-BLANK_SCREENSHOT')).toBeVisible();
      await page.getByTestId('runs-load-older').click();
      expect(await touchTargetFailures(page, { root: '[data-testid="page-runs"]' }), 'Runs targets').toEqual([]);
      expect(await fadingControls(page, { root: '[data-testid="page-runs"]' }), 'Runs controls that fade').toEqual([]);
      await page.goto(`/runs/${FIXTURE_RUN.finished}`);
      await expect(page.getByTestId('run-receipt-items')).toBeVisible();
      expect(await touchTargetFailures(page, { root: '[data-testid="page-runs"]' }), 'run detail targets').toEqual([]);
      expect(
        await fadingControls(page, { root: '[data-testid="page-runs"]' }),
        'run detail controls that fade'
      ).toEqual([]);
      await page.goto('/catalog');
      await expect(page.getByTestId('enrich-banner-runs')).toBeVisible();
      const banner = '[role="status"]:has([data-testid="enrich-banner-runs"])';
      expect(await touchTargetFailures(page, { root: banner }), 'banner targets').toEqual([]);
      expect(await fadingControls(page, { root: banner }), 'banner controls that fade').toEqual([]);
      await page.goto('/runs');
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(sideways, 'no sideways scroll on Runs').toBeLessThanOrEqual(0);
      await testInfo.attach('runs-phone.png', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      });
    });
  });

  test.describe('focus comes back when the dialog closes', () => {
    const opener = (page: Page) => page.getByTestId('enrich-product-button').first();

    async function openByKeyboard(page: Page) {
      await openProduct(page, LOOK.csp);
      await opener(page).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('enrich-cost')).toBeVisible();
      await expect(page.getByTestId('enrich-dialog-title')).toBeFocused();
    }

    test('Escape returns to the button that opened it', async ({ page }) => {
      await openByKeyboard(page);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('enrich-dialog')).toBeHidden();
      await expect(opener(page)).toBeFocused();
    });

    test('Cancel, the close button and a click outside return there too', async ({ page }) => {
      await openByKeyboard(page);
      await page.getByTestId('enrich-cancel').click();
      await expect(opener(page)).toBeFocused();

      await opener(page).click();
      await expect(page.getByTestId('enrich-cost')).toBeVisible();
      await page.getByRole('button', { name: 'Close' }).click();
      await expect(opener(page)).toBeFocused();

      await opener(page).click();
      await expect(page.getByTestId('enrich-cost')).toBeVisible();
      await page.mouse.click(5, 5); // on the dimmed page, outside the dialog
      await expect(page.getByTestId('enrich-dialog')).toBeHidden();
      await expect(opener(page)).toBeFocused();
    });

    test('after a confirmed request the app lands on the run (the opener is gone with the page)', async ({ page }) => {
      await openFromCatalog(page, 'q=kestrel', [NEVER.cancelPath]);
      await page.getByTestId('enrich-confirm').click();
      await expect(page.getByTestId('enrich-dialog')).toBeHidden();
      await expect(page).toHaveURL(/\/runs\/\d+$/);
      await expect(page.locator('#main')).toBeVisible();
    });

    test('when neither the opener nor the banner exists, focus lands on the main landmark, never on the page body', async ({
      page,
    }) => {
      await openByKeyboard(page);
      // the opener disappears while the dialog is open (the product page re-renders without it)
      await opener(page).evaluate((element) => element.remove());
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('enrich-dialog')).toBeHidden();
      await expect(page.locator('#main')).toBeFocused();
    });
  });
});

// last on purpose: it cancels what the tests above left open to get products that were never enriched again
test.describe('as an admin, after confirming', () => {
  test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.admin } });

  /** Cancels what earlier tests left open (the fixture's own open run stays), so their products are never-enriched again. */
  async function cancelLeftovers(request: APIRequestContext) {
    const listed = await request.get('/api/runs');
    const runs = ((await listed.json()) as { runs: { id: string; state: string }[] }).runs;
    for (const run of runs) {
      if (run.id !== FIXTURE_RUN.open && (run.state === 'QUEUED' || run.state === 'RUNNING')) {
        await request.post(`/api/runs/${run.id}/cancel`, { data: {} });
      }
    }
  }

  test('confirming one product lands on its run, with the product listed and the product page linking back to it', async ({
    page,
    request,
  }) => {
    await cancelLeftovers(request);
    await openFromProduct(page, NEVER.cancelPath);
    await page.getByTestId('enrich-confirm').click();
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    await expect(page).toHaveURL(/\/runs\/\d+$/);
    const id = new URL(page.url()).pathname.split('/').pop()!;
    const queued = await requestsOf(request, NEVER.cancelPath);
    expect(
      queued.map((item) => item.id),
      'the run of the URL is the request that was queued'
    ).toContain(id);
    await expect(page.getByTestId(`run-tracker-${id}`)).toBeVisible();
    await expect(page.getByTestId(`receipt-item-${NEVER.cancelPath}`)).toBeVisible();

    await page.goto(`/review/${NEVER.cancelPath}`);
    const link = page.getByTestId('enrich-view-run').first();
    await expect(link).toHaveAttribute('href', `/runs/${id}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/runs/${id}$`));
    await cancelLeftovers(request);
  });

  test('confirming a batch from the catalog lands on its run, with every product listed while it is open', async ({
    page,
    request,
  }) => {
    await cancelLeftovers(request);
    await openFromCatalog(page, 'q=kestrel', [NEVER.staleA, NEVER.staleB]);
    await page.getByTestId('enrich-confirm').click();
    await expect(page.getByTestId('enrich-dialog')).toBeHidden();
    await expect(page).toHaveURL(/\/runs\/\d+$/);
    const id = new URL(page.url()).pathname.split('/').pop()!;
    await expect(page.getByTestId(`run-tracker-${id}`)).toBeVisible();
    await expect(page.getByTestId(`receipt-item-${NEVER.staleA}`)).toBeVisible();
    await expect(page.getByTestId(`receipt-item-${NEVER.staleB}`)).toBeVisible();
    await cancelLeftovers(request);
  });
});
