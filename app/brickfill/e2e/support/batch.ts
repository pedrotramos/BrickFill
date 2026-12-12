import { expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';
import { waitForScreen } from './review';

/** The fixture's batch category: 43 phones, 40 of them eligible. */
export const BATCH = { categoryId: 'C-PHONES', categoryName: 'Phones' } as const;

export async function openBatchPage(page: Page, query = ''): Promise<void> {
  await page.goto(`/review/batch${query}`);
  await waitForScreen(page, 'page-batch');
}

/** Picks a category in the searchable picker of step 1. */
export async function chooseCategory(page: Page, name: string): Promise<void> {
  await page.getByRole('combobox', { name: 'Category' }).click();
  await page.getByRole('option', { name }).click();
  await expect(page.getByTestId('batch-eligible-count').or(page.getByTestId('batch-none-eligible'))).toBeVisible();
}

/** Judges the product on screen as passed with the key, and waits for its result row. */
export async function passWithKey(page: Page): Promise<void> {
  await expect(page.getByTestId('sample-decision')).toBeVisible();
  const saved = page.waitForResponse(
    (r) => /\/api\/review\/batch\/[^/]+\/sample\//.test(r.url()) && r.request().method() === 'PUT'
  );
  await page.keyboard.press('a');
  expect((await saved).status()).toBe(200);
  await expect(page.getByTestId('sample-result')).toBeVisible();
}

/**
 * Waits until every running animation and transition on the page has finished (a dialog fading in, a bar growing), so
 * an axe scan paints the final colours and not a frame halfway. It waits on the browser's own animation promises.
 */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // a pulsing dot or a spinner never finishes; only animations that end are waited for
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined))
    )
  );
}

/**
 * Counts the reads (GET /api/...) a test makes, which the server's limiter counts against one shared bucket of 300 a
 * minute per address in fixture mode. Call `report()` at the end: the number is attached to the test as an annotation
 * and printed, so a spec that gets heavier is seen.
 */
export function countReads(page: Page, testInfo: TestInfo) {
  const reads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.startsWith('/api/')) reads.push(url.pathname);
  });
  return {
    reads,
    report() {
      testInfo.annotations.push({ type: 'reads', description: String(reads.length) });
      console.log(`reads: ${reads.length}  ${testInfo.title}`);
    },
  };
}

/** The batch the fixture seeds (server/dev/seed/extensions/batch.ts): fixed id, blocked by one defect. */
export const SEEDED_BATCH_ID = '00000000-0000-4000-8000-000000000001';

/** An id in the shape the server makes that no batch has: an old or foreign address. */
export const UNKNOWN_BATCH_ID = '00000000-0000-4000-8000-0000000000ff';

/** Turns the workspace switch of guarded batch approval on or off, as an administrator (the `X-Dev-User` of `request`). */
export async function setBatchSwitch(request: APIRequestContext, enabled: boolean): Promise<void> {
  const current = (await (await request.get('/api/settings')).json()) as {
    app: {
      contentLanguage: string;
      catalogLanguage: string | null;
      contentProfile: unknown;
      market: string | null;
      overrides: Record<string, unknown>;
      version: number;
    };
  };
  const { app } = current;
  const saved = await request.put('/api/settings', {
    data: {
      contentLanguage: app.contentLanguage,
      catalogLanguage: app.catalogLanguage,
      contentProfile: app.contentProfile,
      market: app.market,
      overrides: { ...app.overrides, batch_enabled: enabled },
      expectedVersion: app.version,
      reason: 'e2e: guarded batch switch',
    },
  });
  expect(saved.status(), await saved.text()).toBe(200);
}

/** The answer of `/api/me` as the server gives it, read the way the page does. */
export async function me(request: APIRequestContext) {
  return (await (await request.get('/api/me')).json()) as {
    roles: string[];
    capabilities: string[];
    setup: { batchEnabled: boolean };
  };
}
