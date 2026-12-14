import { expect, test, type Page } from '@playwright/test';
import { scan } from '../support/a11y';
import { USERS } from '../support/fixture';
import { expectArrowKeys, expectSegmented } from '../support/segmented';
import { fadingControls, touchTargetFailures } from '../support/touch';

/**
 * Team and Audit (FE-8) under the enforcing CSP, with the three fixture users (X-Dev-User): the administrator edits,
 * everybody else reads with the reason; the audit log filters, expands, pages by cursor and exports (ADMIN only).
 */

const as = (user: string) => ({ extraHTTPHeaders: { 'X-Dev-User': user } });

/** No CSP violation and no console error while a page is used. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (/content security policy|violates the following/i.test(message.text())) problems.push(message.text());
  });
  void page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener('securitypolicyviolation', (event) =>
      (window as unknown as { __csp: string[] }).__csp.push(`${event.violatedDirective} ${event.blockedURI}`)
    );
  });
  return async () => {
    const seen = await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
    expect([...problems, ...seen], 'CSP violations').toEqual([]);
  };
}

test.describe('administrator', () => {
  test.use(as(USERS.admin));

  test('sees the budget, edits a person in a draft and saves it with a reason', async ({ page }, testInfo) => {
    const noCsp = watch(page);
    await page.goto('/team');
    await expect(page.getByTestId('team-budget')).toBeVisible();
    await expect(page.getByTestId('team-budget-summary')).toContainText(/of .* credits/);
    await expect(page.getByTestId('team-readonly')).toHaveCount(0);

    const email = `e2e.${Date.now()}@fixture.example`;
    await page.getByLabel('E-mail address').fill('not an email');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('#team-add-problem')).toContainText('valid e-mail');
    await page.getByLabel('E-mail address').fill(email);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByTestId(`team-row-${email}`)).toBeVisible();
    await expect(page.getByTestId('team-save-bar')).toContainText('1 change not saved');

    await page.getByTestId(`team-role-${email}-REVIEWER`).check();
    await page.getByTestId(`team-limit-${email}`).click();
    await expect(page.getByTestId('team-limit-effect')).toContainText('credits');
    await page.getByLabel('Use the workspace default').uncheck();
    await page.getByLabel('Products per day').fill('40');
    await expect(page.getByTestId('team-limit-effect')).toContainText('40 products per day');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByTestId(`team-limit-${email}`)).toContainText('40 per day');

    await page.getByLabel('Reason (optional)').fill('Joined the catalog team');
    await testInfo.attach('team-draft.png', { body: await page.screenshot(), contentType: 'image/png' });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByTestId('team-saved')).toBeVisible();
    await expect(page.getByTestId('team-save-bar')).toHaveCount(0);

    // the role change is an audit event with its reason
    await page.goto(`/audit?q=${encodeURIComponent(email)}`);
    await expect(page.getByTestId('audit-sentence').first()).toContainText('changed the access');
    await expect(page.getByTestId('audit-row-reason').first()).toContainText('Joined the catalog team');
    await noCsp();
  });

  test('cannot leave the workspace without an active administrator', async ({ page }) => {
    await page.goto('/team');
    await page.getByTestId('team-role-ana.admin@fixture.example-ADMIN').uncheck();
    await expect(page.getByTestId('team-last-admin')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByTestId('team-save-bar')).toHaveCount(0);
  });

  test('edits the workspace limits and keeps the version honest', async ({ page }) => {
    await page.goto('/team');
    await page.getByRole('button', { name: 'Edit limits' }).click();
    await page.getByLabel('Alert at (%)').fill('150');
    await expect(page.getByText('whole number from 1 to 100')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save limits' })).toBeDisabled();
    await page.getByLabel('Alert at (%)').fill('85');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByTestId('team-limits-alert')).toHaveText('85%');
    // and back, so the next run starts from the same limits
    await page.getByRole('button', { name: 'Edit limits' }).click();
    await page.getByLabel('Alert at (%)').fill('80');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByTestId('team-limits-alert')).toHaveText('80%');
  });

  test('no serious accessibility violation on Team or Audit', async ({ page }, testInfo) => {
    await page.goto('/team');
    await expect(page.getByTestId('team-people')).toBeVisible();
    expect((await scan(page, testInfo, 'team')).rules).toEqual([]);
    expect(await fadingControls(page), 'Team: controls that transition opacity or "all"').toEqual([]);
    await page.goto('/audit');
    await expect(page.getByTestId('audit-stream')).toBeVisible();
    await page.getByTestId('audit-row-toggle').first().click();
    expect((await scan(page, testInfo, 'audit')).rules).toEqual([]);
    expect(await fadingControls(page), 'Audit: controls that transition opacity or "all"').toEqual([]);
  });

  test('the actor filter is one segmented control: joined, one selected, arrow keys, 44 px on touch', async ({
    page,
  }) => {
    await page.goto('/audit');
    const group = page.getByTestId('audit-actor');
    const options = group.locator('[data-slot=toggle-group-item]');
    await expect(options).toHaveCount(4);
    await expectSegmented(group, options);
    await expect(group).toHaveAttribute('aria-label', 'Who');
    await expectArrowKeys(page, options);
    // choosing moves the one selected option and the address with it
    await options.nth(2).click();
    await expect(page).toHaveURL(/actor=AI/);
    await expect(options.nth(2)).toHaveAttribute('data-state', 'on');
    await expectSegmented(group, options);
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('the segmented actor filter fits 390 px with 44 px options', async ({ page }) => {
      await page.goto('/audit');
      const group = page.getByTestId('audit-actor');
      const options = group.locator('[data-slot=toggle-group-item]');
      await expect(options).toHaveCount(4);
      await expectSegmented(group, options, true);
    });
  });

  test('exports the log as CSV with the current filters', async ({ page }) => {
    await page.goto('/audit?actor=PERSON');
    const download = page.waitForEvent('download');
    await page.getByTestId('audit-export').click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^brickfill-audit-.*\.csv$/);
  });
});

test.describe('everybody else', () => {
  test.use(as(USERS.reviewer));

  test('reads the team with the reason it is read-only, sees the roster without limits, and cannot export', async ({
    page,
  }) => {
    await page.goto('/team');
    await expect(page.getByTestId('team-readonly')).toContainText('Only administrators');
    await expect(page.getByTestId('team-yours-summary')).toContainText('of 50');
    await expect(page.getByRole('button', { name: 'Edit limits' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await expect(page.getByTestId('team-matrix')).toBeVisible();
    // everybody is listed with roles; limits and usage of other people are not part of what the server sends
    for (const email of ['ana.admin', 'maria.reviewer', 'rui.requester']) {
      await expect(page.getByTestId(`team-row-${email}@fixture.example`)).toBeVisible();
    }
    await expect(page.getByTestId('team-row-ana.admin@fixture.example')).toContainText('Administrator');
    await expect(page.locator('[data-testid^="team-limit-text-"]')).toHaveCount(0);
    await expect(page.getByTestId('team-people')).not.toContainText('New');

    await page.goto('/audit');
    await expect(page.getByTestId('audit-stream')).toBeVisible();
    await expect(page.getByTestId('audit-export')).toHaveCount(0);
    await expect(page.getByTestId('audit-footer')).toContainText('Only administrators can export');
  });

  test('the roster is readable by the requester too', async ({ browser }) => {
    const context = await browser.newContext({ ...as(USERS.requester) });
    const page = await context.newPage();
    await page.goto('/team');
    await expect(page.getByTestId('team-row-maria.reviewer@fixture.example')).toBeVisible();
    await context.close();
  });
});

const event = (n: number, over: Record<string, unknown> = {}) => ({
  id: `a:${n}`,
  at: new Date(Date.now() - n * 60_000).toISOString(),
  actor: { type: 'PERSON', name: 'maria.reviewer@fixture.example' },
  action: 'REVIEW_UPDATED',
  object: { kind: 'PRODUCT', id: `79000000${n}`, label: 'status' },
  productEan: `79000000${n}`,
  before: 'PENDING',
  after: 'APPROVED',
  reason: null,
  reasonCode: null,
  runId: null,
  ruleId: null,
  sampleIds: null,
  requestId: null,
  source: 'audit',
  ...over,
});

test.describe('audit log', () => {
  test.use(as(USERS.admin));

  test('pages by cursor, filters by actor, expands image-order and batch rows, and explains an empty result', async ({
    page,
  }) => {
    const noCsp = watch(page);
    const seen: string[] = [];
    await page.route(/\/api\/audit(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      seen.push(url.search);
      const q = url.searchParams.get('q');
      if (q === 'nothing-like-this') return route.fulfill({ json: { events: [], nextCursor: null } });
      if (url.searchParams.get('cursor') === 'page2') {
        return route.fulfill({ json: { events: [event(3), event(4)], nextCursor: null } });
      }
      return route.fulfill({
        json: {
          events: [
            event(1, {
              action: 'IMAGE_ORDER_CHANGED',
              before: '["img_1","img_2","img_3"]',
              after: '["img_3","img_1","img_2"]',
              reason: 'Front view first',
            }),
            event(2, {
              action: 'BATCH_APPROVED',
              ruleId: 'rule-headphones-v3',
              sampleIds: ['7900000001027', '7900000001034'],
              runId: 'run-9',
            }),
          ],
          nextCursor: 'page2',
        },
      });
    });
    await page.goto('/audit');
    await expect(page.getByTestId('audit-row-a:1')).toBeVisible();
    await expect(page.getByTestId('audit-row-a:1')).toContainText('reordered the photos');

    await page.getByTestId('audit-row-a:1').getByTestId('audit-row-toggle').click();
    await expect(page.getByTestId('audit-photo-order')).toHaveCount(2);
    await page.getByTestId('audit-row-a:2').getByTestId('audit-row-toggle').click();
    await expect(page.getByTestId('audit-batch')).toContainText('rule-headphones-v3');
    await expect(page.getByTestId('audit-batch')).toContainText('7900000001034');

    await page.getByTestId('audit-load-more').click();
    await expect(page.getByTestId('audit-row-a:4')).toBeVisible();
    await expect(page.getByTestId('audit-load-more')).toHaveCount(0);
    await expect(page.getByTestId('audit-more')).toContainText('every event');
    expect(seen.some((search) => search.includes('cursor=page2'))).toBe(true);

    await page.getByTestId('audit-actor-AI').click();
    await expect(page).toHaveURL(/actor=AI/);
    await expect.poll(() => seen.some((search) => search.includes('actorType=AI'))).toBe(true);

    await page.getByTestId('audit-search').fill('nothing-like-this');
    await expect(page.getByTestId('audit-empty')).toContainText('No events match');
    await page.getByTestId('audit-empty-clear').click();
    await expect(page.getByTestId('audit-stream')).toBeVisible();
    await noCsp();
  });

  test('finds an event by its id', async ({ page }) => {
    await page.goto('/audit');
    await expect(page.getByTestId('audit-stream')).toBeVisible();
    const id = (await page.getByTestId('audit-event-id').nth(2).textContent())!.trim();
    await page.getByTestId('audit-search').fill(id);
    await expect(page).toHaveURL(/q=/);
    await expect(page.getByTestId(`audit-row-${id}`)).toBeVisible();
    expect(await page.getByTestId('audit-event-id').count()).toBeLessThan(50);
  });

  test('shows the part of an e-mail before the @ with the full address in a title, and states in words', async ({
    page,
  }) => {
    await page.route(/\/api\/audit(\?|$)/, (route) =>
      route.fulfill({
        json: {
          events: [
            event(1, {
              action: 'ATTRIBUTE_CHECKED',
              before: 'TO_CHECK',
              after: 'ACCEPTED',
              object: { kind: 'PRODUCT', id: '1', label: 'attribute.color' },
            }),
            event(2, { before: 'AWAITING_REVIEW', after: 'SHELF_READY' }),
            event(3, {
              action: 'ATTRIBUTE_OVERRIDDEN',
              before: 'USB',
              after: 'LED',
              object: { kind: 'PRODUCT', id: '1', label: 'attribute.connector' },
            }),
          ],
          nextCursor: null,
        },
      })
    );
    await page.goto('/audit');
    const sentence = page.getByTestId('audit-row-a:1').getByTestId('audit-sentence');
    await expect(sentence).toContainText('maria.reviewer marked color');
    await expect(sentence).toHaveAttribute('title', 'maria.reviewer@fixture.example');
    await expect(sentence).toContainText('(maria.reviewer@fixture.example)'); // the accessible name keeps the address
    await expect(sentence).toContainText('accepted');
    await page.getByTestId('audit-row-a:1').getByTestId('audit-row-toggle').click();
    await expect(page.getByTestId('audit-row-a:1')).toContainText('To check');

    await page.getByTestId('audit-row-a:2').getByTestId('audit-row-toggle').click();
    await expect(page.getByTestId('audit-row-a:2')).toContainText('Awaiting review');
    await expect(page.getByTestId('audit-row-a:2')).toContainText('Shelf ready');

    // a product value is never reworded
    await page.getByTestId('audit-row-a:3').getByTestId('audit-row-toggle').click();
    await expect(page.getByTestId('audit-row-a:3')).toContainText('USB');
    await expect(page.getByTestId('audit-row-a:3')).toContainText('LED');
  });

  test('says when the log cannot be loaded and tries again', async ({ page }) => {
    let fail = true;
    await page.route(/\/api\/audit(\?|$)/, (route) =>
      fail
        ? route.fulfill({ status: 500, json: { code: 'AUDIT_LOAD_FAILED', error: 'x' } })
        : route.fulfill({ json: { events: [], nextCursor: null } })
    );
    await page.goto('/audit');
    await expect(page.getByTestId('audit-error')).toContainText('could not be loaded');
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('audit-empty')).toContainText('Nothing has been recorded yet');
  });
});

const POPPER = '[data-radix-popper-content-wrapper]';

/** The shared helpers of e2e/support/touch.ts over everything visible: size (under touch) and no fading controls. */
async function expectTouchReady(page: Page, label: string, root?: string) {
  expect(await touchTargetFailures(page, { root }), `${label}: controls under 44x44`).toEqual([]);
  expect(await fadingControls(page, { root }), `${label}: controls that transition opacity or "all"`).toEqual([]);
}

test.describe('on a phone (coarse pointer)', () => {
  test.use({ ...as(USERS.admin), viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  test('Team: every interactive element, the limit popover and the limits form', async ({ page }, testInfo) => {
    const noCsp = watch(page);
    await page.goto('/team');
    await expect(page.getByTestId('team-people')).toBeVisible();
    expect(await overflow(page), 'horizontal overflow').toBeLessThanOrEqual(0);
    await expectTouchReady(page, 'the Team page');
    expect((await scan(page, testInfo, 'team-phone')).rules).toEqual([]);

    await page.getByTestId('team-limit-maria.reviewer@fixture.example').click();
    await expect(page.getByTestId('team-limit-popover')).toBeVisible();
    await expectTouchReady(page, 'the limit popover', POPPER);
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Edit limits' }).click();
    await expect(page.getByTestId('team-limits-form')).toBeVisible();
    await expectTouchReady(page, 'the limits form', '[data-testid=team-limits-form]');
    await noCsp();
  });

  test('Team, read-only (a reviewer): every interactive element', async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      ...as(USERS.reviewer),
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto('/team');
    await expect(page.getByTestId('team-readonly')).toBeVisible();
    expect(await overflow(page), 'horizontal overflow').toBeLessThanOrEqual(0);
    await expectTouchReady(page, 'the read-only Team page');
    expect((await scan(page, testInfo, 'team-readonly-phone')).rules).toEqual([]);
    await context.close();
  });

  test('Audit: every interactive element, rows open, the date range and the selects', async ({ page }, testInfo) => {
    const noCsp = watch(page);
    await page.route(/\/api\/audit(\?|$)/, (route) =>
      route.fulfill({
        json: {
          events: [
            event(1, {
              action: 'BATCH_APPROVED',
              ruleId: 'rule-headphones-v3',
              sampleIds: ['7900000001027', '7900000001034'],
              runId: 'run-9',
              requestId: '42',
              reason: 'Sample checked',
            }),
            event(2, { action: 'IMAGE_ORDER_CHANGED', before: '["i1","i2"]', after: '["i2","i1"]' }),
            event(3),
          ],
          nextCursor: 'more',
        },
      })
    );
    await page.goto('/audit');
    await expect(page.getByTestId('audit-stream')).toBeVisible();
    expect(await overflow(page), 'horizontal overflow').toBeLessThanOrEqual(0);
    await expectTouchReady(page, 'the Audit page');

    for (const id of ['a:1', 'a:2']) await page.getByTestId(`audit-row-${id}`).getByTestId('audit-row-toggle').click();
    await expectTouchReady(page, 'rows open (links to samples and the request)');
    expect((await scan(page, testInfo, 'audit-phone')).rules).toEqual([]);

    // the date range, the search and a chip together: the filters keep each other
    await page.getByTestId('audit-from').fill('2026-12-01');
    await page.getByTestId('audit-to').fill('2026-12-11');
    await page.getByTestId('audit-search').fill('maria');
    await page.getByTestId('audit-actor-PERSON').click();
    await expect(page).toHaveURL(/q=maria/);
    await expect(page).toHaveURL(/actor=PERSON/);
    await expect(page).toHaveURL(/from=2026-12-01/);
    await expect(page).toHaveURL(/to=2026-12-11/);
    await expect(page.getByTestId('audit-clear')).toBeVisible();
    await expectTouchReady(page, 'filters in use');

    // the event type select, open: its listbox options
    await page.getByTestId('audit-action').click();
    await expect(page.getByRole('option').first()).toBeVisible();
    await expectTouchReady(page, 'the open event type list', POPPER);
    await page.keyboard.press('Escape');
    await noCsp();
  });
});
