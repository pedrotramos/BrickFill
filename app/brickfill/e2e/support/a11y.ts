import AxeBuilder from '@axe-core/playwright';
import type { Page, TestInfo } from '@playwright/test';

/** WCAG 2.2 AA rule tags axe runs for every route (QA-2 turns the serious/critical count into a gate). */
export const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface AxeSummary {
  url: string;
  serious: number;
  critical: number;
  rules: string[];
}

/** Scans the page, attaches the full result as an artifact and returns the counts that matter. */
export async function scan(page: Page, testInfo: TestInfo, name: string): Promise<AxeSummary> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  await testInfo.attach(`axe-${name}.json`, {
    body: JSON.stringify(results.violations, null, 2),
    contentType: 'application/json',
  });
  const hard = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  return {
    url: results.url,
    serious: hard.filter((v) => v.impact === 'serious').length,
    critical: hard.filter((v) => v.impact === 'critical').length,
    rules: hard.map((v) => v.id),
  };
}
