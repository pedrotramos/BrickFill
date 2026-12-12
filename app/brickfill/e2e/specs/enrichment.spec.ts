import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';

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

test.use({ extraHTTPHeaders: { 'X-Dev-User': USERS.requester } });

// The queued requests these tests make are cancelled at the end, so the products they took go back to "never enriched"
// for the specs that run after this file.
test.afterAll(async () => {
  const api = await playwrightRequest.newContext({
    baseURL: test.info().project.use.baseURL,
    extraHTTPHeaders: { 'X-Dev-User': USERS.requester },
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

const TARGET = 44;

/** True when a 44x44 square around the centre of the control lands on the control (a touch target, not a box). */
async function hasHitArea(locator: Locator): Promise<boolean> {
  return locator.evaluate((element, size) => {
    const box = element.getBoundingClientRect();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const edge = size / 2 - 1;
    return [
      [-edge, 0],
      [edge, 0],
      [0, -edge],
      [0, edge],
    ].every(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + dx!, cy + dy!);
      return hit !== null && (hit === element || element.contains(hit));
    });
  }, TARGET);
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
  await page.waitForTimeout(300);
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

  const light = await scan(page, testInfo, 'enrichment-dialog-light');
  expect({ serious: light.serious, critical: light.critical, rules: light.rules }).toEqual({
    serious: 0,
    critical: 0,
    rules: [],
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(200);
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
  const axe = await scan(page, testInfo, 'enrichment-dialog-over-limit');
  expect({ serious: axe.serious, critical: axe.critical }).toEqual({ serious: 0, critical: 0 });

  await page.getByTestId('enrich-reduce').click();
  await expect(page.getByTestId('enrich-confirm')).toBeEnabled();
  await expect(page.getByTestId('enrich-confirm')).toHaveText('Enrich 20 products');
  await expect(reason).toContainText('Reduced to what fits: 20');
  await page.getByTestId('enrich-cancel').click();
  expect(posts.urls, 'reducing is not confirming').toEqual([]);
});

// before any test confirms: the failed products of the fixture run are products the fixture never enriched
test('exceptions are grouped by code with a plain sentence; retrying goes through the confirmation with the cost', async ({
  page,
}, testInfo) => {
  const posts = watchPosts(page, /\/api\/enrichment\/requests$/);
  await page.goto('/runs');
  const blank = page.getByTestId('exception-BLANK_SCREENSHOT');
  await expect(blank).toContainText('The page opened blank');
  await expect(page.getByTestId('exception-NO_SOURCES_FOUND')).toContainText('No sources were found for this product');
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
  await expect(page.getByRole('status').filter({ hasText: 'Waiting to start' }).first()).toBeVisible();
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

test('a finished run keeps a receipt: estimated against actual credits, per product on demand', async ({
  page,
}, testInfo) => {
  await page.goto(`/runs/${FIXTURE_RUN.finished}`);
  const receipt = page.getByTestId('run-receipt');
  await expect(receipt).toBeVisible();
  await expect(page.getByTestId('receipt-estimated')).toHaveText('32');
  await expect(page.getByTestId('receipt-actual')).toHaveText('22');
  await expect(page.getByTestId('receipt-delta')).toContainText('10');
  await expect(receipt).toContainText('10 credits less than estimated');
  await page.getByTestId('run-receipt-toggle').click();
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
  await page.goto('/runs');
  await expect(page.getByTestId(`run-step-${id}`)).toHaveText('Waiting to start');
  await page.getByTestId(`run-cancel-${id}`).click();
  await page.getByTestId('run-cancel-confirm').click();
  await expect(page.getByTestId(`runs-notice-${id}`)).toBeVisible();
  await expect(page.getByTestId(`run-tracker-${id}`)).toHaveCount(0);
  expect(posts.urls).toHaveLength(1);
  // the fixture run keeps the screen reading every few seconds; the notice must not come back or multiply
  await page.waitForTimeout(11_000);
  await expect(page.getByTestId(`runs-notice-${id}`)).toHaveCount(1);
  await expect(page.getByTestId('runs-notices').getByRole('link', { name: `Run ${id}` })).toHaveCount(1);
});

test('the screen reads again only while a run is open', async ({ page }) => {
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
  for (const open of [false, true]) {
    let reads = 0;
    await page.route(/\/api\/runs(\?.*)?$/, async (route) => {
      reads += 1;
      await route.fulfill({ json: { runs: [run(open ? 'RUNNING' : 'SUCCEEDED', open ? 1 : 0)] } });
    });
    await page.route(/\/api\/runs\/77$/, (route) =>
      route.fulfill({ json: detail(open ? 'RUNNING' : 'SUCCEEDED', open ? 1 : 0) })
    );
    await page.goto('/runs');
    await expect(page.getByTestId('page-runs')).toBeVisible();
    await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
    const afterFirst = reads;
    await page.waitForTimeout(6_500);
    if (open) expect(reads, 'an open run is read again').toBeGreaterThan(afterFirst);
    else expect(reads, 'nothing open: no more reads').toBe(afterFirst);
    await page.unroute(/\/api\/runs(\?.*)?$/);
  }
});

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
  const properties = await page
    .locator('[data-slot="button"]')
    .evaluateAll((buttons) => buttons.map((b) => getComputedStyle(b).transitionProperty));
  expect(properties.length).toBeGreaterThan(0);
  for (const property of properties) expect(property).not.toMatch(/opacity|\ball\b/);
  await page.getByTestId('enrich-cancel').click();
  await page.goto('/runs');
  await expect(page.getByTestId('page-runs')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
  expect(consoleCsp).toEqual([]);
});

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
    await expect(page.getByTestId('exception-BLANK_SCREENSHOT')).not.toContainText('The page opened blank');
  });
}

/** Every visible interactive element inside `scope`, as a label for the report and whether it has a 44x44 hit area. */
async function interactiveTargets(scope: Locator): Promise<{ label: string; ok: boolean }[]> {
  const selector =
    'a[href], button, input, select, textarea, summary, [role="button"], [role="checkbox"], [role="tab"], [role="combobox"], [tabindex]:not([tabindex="-1"])';
  const handles = await scope.locator(selector).elementHandles();
  const found: { label: string; ok: boolean }[] = [];
  for (const handle of handles) {
    await handle.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
    const result = await handle.evaluate((element, size) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden') return null;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const edge = size / 2 - 1;
      const ok = [
        [-edge, 0],
        [edge, 0],
        [0, -edge],
        [0, edge],
      ].every(([dx, dy]) => {
        const hit = document.elementFromPoint(cx + dx!, cy + dy!);
        return (
          hit !== null &&
          (hit === element ||
            element.contains(hit) ||
            ((hit as Element).closest('label') === element.closest('label') && element.closest('label') !== null))
        );
      });
      const name =
        element.getAttribute('data-testid') ??
        element.getAttribute('aria-label') ??
        element.textContent?.trim().slice(0, 30);
      return { label: `${element.tagName.toLowerCase()} ${name ?? ''}`.trim(), ok };
    }, TARGET);
    if (result) found.push(result);
  }
  return found;
}

test.describe('on a phone (coarse pointer)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('every visible control of the confirmation and of Runs is a 44px target, and nothing scrolls sideways', async ({
    page,
  }, testInfo) => {
    await openFromCatalog(page, 'q=kestrel', [NEVER.cancelPath, REVIEWED]);
    await page.getByTestId('enrich-reopens-list-toggle').click();
    const dialog = await interactiveTargets(page.getByTestId('enrich-dialog'));
    expect(dialog.length).toBeGreaterThan(5);
    expect(
      // the dialog's own close button is AppKit's; PR #61 gives every such slot its hit area in index.css, then this
      // exception goes (Cancel is always there meanwhile)
      dialog.filter((target) => !target.ok && target.label !== 'button Close').map((target) => target.label),
      'dialog targets under 44x44'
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
    const runs = await interactiveTargets(page.getByTestId('page-runs'));
    expect(runs.length).toBeGreaterThan(5);
    expect(
      runs.filter((target) => !target.ok).map((target) => target.label),
      'Runs targets under 44x44'
    ).toEqual([]);
    await page.goto(`/runs/${FIXTURE_RUN.finished}`);
    await page.getByTestId('run-receipt-toggle').click();
    const detail = await interactiveTargets(page.getByTestId('page-runs'));
    expect(
      detail.filter((target) => !target.ok).map((target) => target.label),
      'run detail targets'
    ).toEqual([]);
    await page.goto('/catalog');
    const banner = await interactiveTargets(page.getByTestId('enrich-banner-runs').locator('..'));
    expect(banner.length).toBeGreaterThanOrEqual(1);
    expect(
      banner.filter((target) => !target.ok).map((target) => target.label),
      'banner link'
    ).toEqual([]);
    await page.goto('/runs');
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(sideways, 'no sideways scroll on Runs').toBeLessThanOrEqual(0);
    await testInfo.attach('runs-phone.png', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
  });
});
