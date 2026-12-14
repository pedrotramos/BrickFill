import type { Page } from '@playwright/test';

/**
 * Every visible interactive element of the page, not a hand-picked few: buttons, links, tabs, comboboxes, summaries,
 * form fields and anything with a button/tab/option/menuitem role. Not targets: elements that are off screen by design
 * (the skip link), clipped (sr-only), hidden from assistive technology, or disabled.
 */
const INTERACTIVE = [
  'button',
  'a[href]',
  'input:not([type=hidden])',
  'select',
  'textarea',
  'summary',
  "[role='button']",
  "[role='tab']",
  "[role='combobox']",
  "[role='option']",
  "[role='menuitem']",
  "[role='switch']",
  "[role='checkbox']",
].join(',');

export interface TouchFailure {
  element: string;
  width: number;
  height: number;
  reason: 'hit-area' | 'covered';
}

/**
 * Under touch emulation: scrolls each visible interactive element to the centre and checks that a 44x44 square around
 * its centre lands on it (the four edge midpoints and four points inside the corners, as the FE-2 helper does). The
 * hit area, not the box: a small look may keep an invisible larger area. `root` limits the scan to what is inside
 * matching elements (an open popover covers the page behind it).
 */
export async function touchTargetFailures(
  page: Page,
  options: { size?: number; root?: string } = {}
): Promise<TouchFailure[]> {
  // a popover or sheet that is still zooming in is smaller than it will be: measure what has settled
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity) // not spinners and pulses
        .map((animation) => animation.finished.catch(() => undefined))
    )
  );
  return page.evaluate(
    ({ selector, target, root }) => {
      const failures: { element: string; width: number; height: number; reason: 'hit-area' | 'covered' }[] = [];
      const describe = (element: Element) =>
        `${element.tagName.toLowerCase()}${element.getAttribute('data-testid') ? `[data-testid=${element.getAttribute('data-testid')}]` : ''} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 40)}"`;
      const scope = root ? [...document.querySelectorAll(root)] : [document];
      for (const element of scope.flatMap((node) => [...node.querySelectorAll(selector)])) {
        const style = getComputedStyle(element);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        if (element.closest("[aria-hidden='true'], [inert]")) continue;
        // a disabled control takes no touch at all (aria-disabled ones still do, and are checked)
        if (element.matches(':disabled')) continue;
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        // clipped text for screen readers (sr-only) and things parked off screen (the skip link) are not targets
        if (box.width <= 1 || box.height <= 1 || box.bottom <= 0 || box.right <= 0) continue;
        element.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = element.getBoundingClientRect();
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        const edge = target / 2 - 1;
        const corner = edge - 6;
        const points = [
          [-edge, 0],
          [edge, 0],
          [0, -edge],
          [0, edge],
          [-corner, -corner],
          [corner, -corner],
          [-corner, corner],
          [corner, corner],
        ];
        const miss = points.some(([dx, dy]) => {
          const hit = document.elementFromPoint(cx + dx!, cy + dy!);
          return hit === null || !(hit === element || element.contains(hit));
        });
        if (miss) {
          const centre = document.elementFromPoint(cx, cy);
          failures.push({
            element: describe(element),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            reason: centre === element || (centre && element.contains(centre)) ? 'hit-area' : 'covered',
          });
        }
      }
      return failures;
    },
    { selector: INTERACTIVE, target: options.size ?? 44, root: options.root ?? null }
  );
}

/** Interactive elements whose computed `transition-property` includes `all` or `opacity` (a control must not fade). */
export async function fadingControls(page: Page, options: { root?: string } = {}): Promise<string[]> {
  return page.evaluate(
    ({ selector, root }) => {
      const found: string[] = [];
      const scope = root ? [...document.querySelectorAll(root)] : [document];
      for (const element of scope.flatMap((node) => [...node.querySelectorAll(selector)])) {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const properties = style.transitionProperty.split(',').map((item) => item.trim());
        const duration = style.transitionDuration.split(',').some((item) => parseFloat(item) > 0);
        if (duration && (properties.includes('all') || properties.includes('opacity'))) {
          found.push(
            `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 40)}" transition-property: ${style.transitionProperty}`
          );
        }
      }
      return found;
    },
    { selector: INTERACTIVE, root: options.root ?? null }
  );
}
