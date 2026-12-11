import { expect, type Page } from '@playwright/test';

export const COLOR = { name: 'Color', original: 'White' } as const;

export async function openProduct(page: Page, ean: string): Promise<void> {
  await page.goto(`/review/${ean}`);
  await expect(page.getByRole('tab', { name: 'Review' })).toBeVisible();
}

/** Edits an attribute through its sheet. Every edit must carry its own evidence (URL + excerpt here). */
export async function editAttributeWithEvidence(
  page: Page,
  attribute: string,
  edit: { value: string; reason: string; sourceUrl: string; excerpt: string }
): Promise<void> {
  await page.getByRole('tab', { name: 'Attributes' }).click();
  await page.getByRole('button', { name: attribute, exact: true }).click();
  const sheet = page.getByRole('dialog', { name: attribute });
  await sheet.getByRole('button', { name: 'Edit value' }).click();
  await sheet.getByRole('textbox', { name: 'New value' }).fill(edit.value);
  await sheet.getByRole('textbox', { name: 'Reason' }).fill(edit.reason);
  await sheet.getByRole('textbox', { name: 'Source URL' }).fill(edit.sourceUrl);
  await sheet.getByRole('textbox', { name: 'Excerpt that proves the value' }).fill(edit.excerpt);
  const saved = page.waitForResponse(
    (response) => response.url().includes('/attribute-overrides') && response.request().method() === 'POST'
  );
  await sheet.getByRole('button', { name: 'Save edit' }).click();
  expect((await saved).status()).toBe(201);
  await sheet.getByRole('button', { name: 'Close' }).first().click();
  await expect(sheet).toBeHidden();
}

/** Picks a decision in the Review tab and saves it; resolves with the response of the save. */
export async function saveDecision(page: Page, decision: 'In review' | 'Approved' | 'Rejected') {
  await page.getByRole('tab', { name: 'Review' }).click();
  await page.getByRole('radio', { name: new RegExp(`^${decision}`) }).check();
  const response = page.waitForResponse(
    (r) => /\/api\/products\/\d+\/review$/.test(r.url()) && r.request().method() === 'PUT'
  );
  await page.getByRole('button', { name: 'Save decision' }).click();
  return response;
}
