import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const COLOR = { code: 'color', name: 'Color', original: 'White' } as const;

/**
 * Waits for a screen to be on the page. If the server answered "too many requests" instead (reads are limited to 300 a
 * minute per person, in fixture mode per X-Dev-User), waits a moment and presses "Try again" only if that button is
 * still there; every wait is bounded. That is the limiter working, not a defect.
 */
export async function waitForScreen(page: Page, testId: string): Promise<void> {
  const screen = page.getByTestId(testId);
  const retry = page.getByRole('button', { name: 'Try again' });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await Promise.race([
      screen.waitFor({ timeout: 15_000 }).then(() => 'ready' as const),
      retry.waitFor({ timeout: 15_000 }).then(() => 'retry' as const),
    ]).catch(() => 'timeout' as const);
    if (state !== 'retry') break;
    // the limiter refills continuously: ask a cheap read until it answers again, then press the button
    await expect
      .poll(async () => (await page.request.get('/api/review/queue/summary')).status(), {
        intervals: [500, 1_000, 2_000],
      })
      .not.toBe(429);
    if (await screen.isVisible()) break;
    if (await retry.isVisible()) await retry.click();
  }
  await expect(screen).toBeVisible();
}

export async function openProduct(page: Page, ean: string): Promise<void> {
  await page.goto(`/review/${ean}`);
  await waitForScreen(page, 'workstation');
  await expect(page.getByTestId('decision-bar')).toBeVisible();
}

/** Opens the group a row is in (values verified by a rule start collapsed) and selects the row. */
export async function selectAttribute(page: Page, code: string): Promise<void> {
  const row = page.getByTestId(`attribute-row-${code}`);
  for (const group of ['checked', 'verified']) {
    if (await row.isVisible()) break;
    const toggle = page.getByTestId(`group-toggle-${group}`);
    if ((await toggle.count()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  }
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
}

/** Edits an attribute in the evidence pane. Every edit must carry its own evidence (URL + excerpt here). */
export async function editAttributeWithEvidence(
  page: Page,
  code: string,
  edit: { value: string; reason: string; sourceUrl: string; excerpt: string }
): Promise<void> {
  await selectAttribute(page, code);
  const panel = page.getByTestId('evidence-panel');
  await panel.getByRole('button', { name: 'Edit value' }).click();
  await panel.getByRole('textbox', { name: 'New value' }).fill(edit.value);
  await panel.getByRole('textbox', { name: 'Reason' }).fill(edit.reason);
  await panel.getByRole('textbox', { name: 'Source URL' }).fill(edit.sourceUrl);
  await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(edit.excerpt);
  const saved = page.waitForResponse(
    (response) => response.url().includes('/attribute-overrides') && response.request().method() === 'POST'
  );
  await panel.getByRole('button', { name: 'Save edit' }).click();
  expect((await saved).status()).toBe(201);
  // the value moves to "Checked" once the page has read the edit back
  await expect(page.getByTestId('group-toggle-checked')).toBeVisible();
}

const isDecision = (r: import('@playwright/test').Response) =>
  /\/api\/products\/\d+\/review$/.test(r.url()) && r.request().method() === 'PUT';

/** Presses Approve; resolves with the response of the save. */
export async function approve(page: Page) {
  const response = page.waitForResponse(isDecision);
  await page.getByTestId('decision-approve').click();
  return response;
}

/**
 * Clears the first `count` values of a product through the API (as another session), so they come back as "To
 * check" with a reason. The fixture has none to check of its own: every value passes a rule.
 */
export async function clearValues(request: APIRequestContext, ean: string, count: number) {
  const headers = {};
  const bundle = (await (await request.get(`/api/products/${ean}/review`, { headers })).json()) as {
    runId: string;
    lastEventId: string | null;
    attributes: { code: string }[];
  };
  let eventId = bundle.lastEventId;
  for (const attribute of bundle.attributes.slice(0, count)) {
    const response = await request.put(`/api/products/${ean}/attributes/${attribute.code}/check`, {
      headers,
      data: { state: 'CLEARED', reason: 'Not on the source page', runId: bundle.runId, expectedEventId: eventId },
    });
    expect(response.status()).toBe(200);
    eventId = ((await response.json()) as { eventId: string }).eventId;
  }
  return bundle.attributes.slice(0, count).map((attribute) => attribute.code);
}

/** The source an edit of a CRITICAL value carries in the specs that edit Storage. */
export const EDIT_EVIDENCE = {
  sourceUrl: 'https://shop.example.com/p/phone/storage',
  excerpt: 'Storage: 256 GB internal',
};

/** Selects an attribute and opens its editor; resolves to the evidence panel. */
export async function startEdit(page: Page, code: string) {
  await selectAttribute(page, code);
  const panel = page.getByTestId('evidence-panel');
  await panel.getByRole('button', { name: 'Edit value' }).click();
  return panel;
}

/** Edits Storage of the open product with the evidence the CRITICAL class asks for. */
export async function editStorage(page: Page, value: string) {
  const panel = await startEdit(page, 'storage');
  await panel.getByRole('textbox', { name: 'New value' }).fill(value);
  await panel.getByRole('textbox', { name: 'Reason' }).fill('The retailer page lists it.');
  await panel.getByRole('textbox', { name: 'Source URL' }).fill(EDIT_EVIDENCE.sourceUrl);
  await panel.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(`Storage: ${value} internal`);
  const saved = page.waitForResponse(
    (response) => response.url().includes('/attribute-overrides') && response.request().method() === 'POST'
  );
  await panel.getByRole('button', { name: 'Save edit' }).click();
  expect((await saved).status()).toBe(201);
}
