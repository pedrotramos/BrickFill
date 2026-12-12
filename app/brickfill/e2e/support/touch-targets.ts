import type { Page } from '@playwright/test';

/** The controls a finger can press. Disabled ones and hidden ones are not targets. */
const INTERACTIVE =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="radio"], [role="checkbox"], [role="combobox"], [role="menuitem"], [role="switch"], [tabindex]:not([tabindex="-1"])';

export interface SmallTarget {
  label: string;
  width: number;
  height: number;
}

/**
 * Every visible interactive element inside `scope` whose box is smaller than 44 x 44 CSS pixels. Meant for a context
 * with `hasTouch` (the app's `@media (pointer: coarse)` rules apply there). An element that is only a wrapper for a
 * larger control (a radio inside its 44px row label) counts as that row.
 */
export async function smallTargets(page: Page, scope = 'body', minimum = 44): Promise<SmallTarget[]> {
  return page.evaluate(
    ({ scope: root, minimum: min, selector }) => {
      const found: { label: string; width: number; height: number }[] = [];
      const container = document.querySelector(root);
      if (!container) return [{ label: `no ${root}`, width: 0, height: 0 }];
      const visible = (element: Element) => {
        const style = getComputedStyle(element);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      };
      for (const element of container.querySelectorAll(selector)) {
        if (!visible(element)) continue;
        if (
          element.closest('[inert], [aria-hidden="true"]') &&
          !element.closest('[role="dialog"], [role="alertdialog"]')
        )
          continue;
        if ((element as HTMLButtonElement).disabled) continue;
        // a control inside a label that is itself big enough is pressed through the label
        const label = element.closest('label');
        const box = (label && visible(label) ? label : element).getBoundingClientRect();
        if (box.width + 0.5 < min || box.height + 0.5 < min) {
          const name =
            element.getAttribute('aria-label') ||
            element.getAttribute('data-testid') ||
            (element.textContent ?? '').trim().slice(0, 40) ||
            element.tagName;
          found.push({
            label: `${element.tagName.toLowerCase()} ${name}`,
            width: Math.round(box.width),
            height: Math.round(box.height),
          });
        }
      }
      return found;
    },
    { scope, minimum, selector: INTERACTIVE }
  );
}
