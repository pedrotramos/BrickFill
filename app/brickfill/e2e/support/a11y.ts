import AxeBuilder from '@axe-core/playwright';
import type { Page, TestInfo } from '@playwright/test';

/** WCAG 2.2 AA rule tags axe runs for every route (QA-2 turns the serious/critical count into a gate). */
export const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface AxeSummary {
  url: string;
  serious: number;
  critical: number;
  rules: string[];
  /** Every violation of any impact (moderate and minor too): the gate of the FE-9 route sweep. */
  all: string[];
  /** One line per failing serious or critical element, so a failure says where and why without opening the report. */
  details: string[];
}

/** One violating node: its selector, and for color contrast the measured colors and ratio. */
function describe(node: { target: unknown[]; any: { data?: unknown }[] }): string {
  const data = (node.any[0]?.data ?? {}) as { fgColor?: string; bgColor?: string; contrastRatio?: number };
  const colors = data.contrastRatio ? ` [${data.fgColor} on ${data.bgColor} = ${data.contrastRatio}]` : '';
  return `${node.target.join(' ')}${colors}`;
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
    all: results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map(describe).join(' | ')}`),
    details: hard.flatMap((v) =>
      v.nodes.map((node) => `${v.id}: ${node.target.join(' ')} — ${node.any[0]?.message ?? node.failureSummary ?? ''}`)
    ),
  };
}
