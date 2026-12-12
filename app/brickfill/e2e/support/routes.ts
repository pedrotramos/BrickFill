import { expect, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from './fixture';

/**
 * Every route of the app (client/src/App.tsx), with a product, a category and a template of the fixture where the path
 * has a parameter. `user` is who looks: the administrator for the screens only an administrator can use fully.
 * The route specs (routes.spec.ts, csp.spec.ts) walk this list, so a new route is added here once.
 */
export interface AppRoute {
  name: string;
  path: string;
  user: string;
}

export const ROUTES: readonly AppRoute[] = [
  { name: 'overview', path: '/', user: USERS.requester },
  { name: 'review index', path: '/review', user: USERS.requester },
  { name: 'review batch', path: '/review/batch', user: USERS.requester },
  { name: 'workstation', path: `/review/${PRODUCTS.routes.ean}`, user: USERS.reviewer },
  { name: 'workstation, images', path: `/review/${PRODUCTS.routes.ean}?step=images`, user: USERS.reviewer },
  { name: 'catalog', path: '/catalog', user: USERS.requester },
  { name: 'catalog, gallery', path: '/catalog?view=gallery', user: USERS.requester },
  { name: 'runs', path: '/runs', user: USERS.admin },
  { name: 'rules', path: '/rules', user: USERS.admin },
  { name: 'rules, a category', path: '/rules/S-HEAD?section=title', user: USERS.admin },
  { name: 'rules, a template', path: '/rules/templates/blenders', user: USERS.admin },
  { name: 'team', path: '/team', user: USERS.admin },
  { name: 'audit', path: '/audit', user: USERS.admin },
  { name: 'not found', path: '/no-such-page', user: USERS.requester },
] as const;

/**
 * Opens a route and waits until it has settled: the network is quiet, the page has a level-1 heading and none of the
 * loading skeletons is left. If the server answered "too many requests" meanwhile (reads are limited per person; that is
 * the limiter working, not a defect) it waits, condition-based, for the limiter to refill and opens the route again.
 */
export async function openRoute(page: Page, path: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let limited = false;
    const onResponse = (response: { status(): number }) => {
      if (response.status() === 429) limited = true;
    };
    page.on('response', onResponse);
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    page.off('response', onResponse);
    if (!limited) break;
    await expect
      .poll(async () => (await page.request.get('/api/review/queue/summary')).status(), {
        intervals: [500, 1_000, 2_000],
        timeout: 30_000,
      })
      .not.toBe(429);
  }
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await expect(page.locator('[data-testid*="skeleton"], [aria-busy="true"]')).toHaveCount(0);
}
