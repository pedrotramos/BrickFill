import { expect, type Page } from '@playwright/test';
import { PRODUCTS, USERS } from './fixture';

/**
 * Every route of the app (client/src/App.tsx), with a product, a category and a template of the fixture where the path
 * has a parameter. `user` is who looks: the administrator for the screens only an administrator can use fully.
 * The route specs (routes.spec.ts, csp.spec.ts) walk this list, so a new route is added here once.
 */
export interface AppRoute {
  name: string;
  /** A concrete address of the fixture. */
  path: string;
  /** The router's own pattern this address stands for (client/src/App.tsx, and `from` of LEGACY_REDIRECTS). */
  declared: string;
  user: string;
}

export const ROUTES: readonly AppRoute[] = [
  { name: 'overview', path: '/', declared: '/', user: USERS.requester },
  { name: 'review index', path: '/review', declared: '/review', user: USERS.requester },
  // a requester, who is told why the guarded batch is not for them; the populated screen is walked in batch.spec.ts
  { name: 'review batch', path: '/review/batch', declared: '/review/batch', user: USERS.requester },
  { name: 'workstation', path: `/review/${PRODUCTS.routes.ean}`, declared: '/review/:ean', user: USERS.reviewer },
  {
    name: 'workstation, images',
    path: `/review/${PRODUCTS.routes.ean}?step=images`,
    declared: '/review/:ean',
    user: USERS.reviewer,
  },
  { name: 'catalog', path: '/catalog', declared: '/catalog', user: USERS.requester },
  { name: 'catalog, gallery', path: '/catalog?view=gallery', declared: '/catalog', user: USERS.requester },
  { name: 'runs', path: '/runs', declared: '/runs', user: USERS.admin },
  { name: 'runs, one request', path: '/runs/1', declared: '/runs/:requestId', user: USERS.admin },
  { name: 'rules', path: '/rules', declared: '/rules', user: USERS.admin },
  { name: 'rules, a category', path: '/rules/S-HEAD?section=title', declared: '/rules/:categoryId', user: USERS.admin },
  { name: 'rules, a template', path: '/rules/templates/blenders', declared: '/rules/templates/:id', user: USERS.admin },
  { name: 'team', path: '/team', declared: '/team', user: USERS.admin },
  { name: 'audit', path: '/audit', declared: '/audit', user: USERS.admin },
  // old 0.4.x addresses: each is replaced by its new one, so the page that is checked is where it lands
  { name: 'legacy product', path: `/catalog/${PRODUCTS.routes.ean}`, declared: '/catalog/:ean', user: USERS.reviewer },
  { name: 'legacy settings', path: '/settings', declared: '/settings', user: USERS.admin },
  { name: 'legacy templates', path: '/templates', declared: '/templates', user: USERS.admin },
  { name: 'legacy template', path: '/templates/blenders', declared: '/templates/:id', user: USERS.admin },
  { name: 'legacy attributes', path: '/attributes', declared: '/attributes', user: USERS.admin },
  { name: 'legacy instructions', path: '/instructions', declared: '/instructions', user: USERS.admin },
  { name: 'not found', path: '/no-such-page', declared: '*', user: USERS.requester },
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
