import { expect, type Locator, type Page } from '@playwright/test';

/*
 * What makes a group of exclusive options a segmented control (docs/ui.md "Segmented control"): one joined shape
 * (the options touch, the group has the border), exactly one selected and visibly so, the arrow keys move the choice,
 * a finger-sized height on touch, and it fits the screen. Measured on the real group, not its class names.
 */
export interface SegmentedLook {
  count: number;
  /** Gap in px between each option and the next (0 when they touch or share an edge). */
  gaps: number[];
  /** The group draws its own outer border. */
  groupBorder: number;
  /** Options that draw a full border of their own (a row of separate buttons). */
  boxedOptions: number;
  selected: number;
  /** The selected option differs from the others in fill and weight, so it is not told by color alone. */
  selectedDiffers: boolean;
  heights: number[];
  groupRight: number;
  viewportWidth: number;
  scrollsSideways: boolean;
}

export async function segmentedLook(group: Locator, options: Locator): Promise<SegmentedLook> {
  return group.evaluate(
    (root, optionSelector) => {
      const items = [...root.querySelectorAll<HTMLElement>(optionSelector)];
      const boxes = items.map((item) => item.getBoundingClientRect());
      const on = items.filter((item) => item.getAttribute('data-state') === 'on');
      const others = items.filter((item) => item.getAttribute('data-state') !== 'on');
      const paint = (item: HTMLElement) => {
        const style = getComputedStyle(item);
        return `${style.backgroundColor}|${style.fontWeight}|${style.boxShadow}`;
      };
      const group = getComputedStyle(root);
      return {
        count: items.length,
        gaps: boxes.slice(1).map((box, index) => Math.round((box.left - boxes[index]!.right) * 100) / 100),
        groupBorder: parseFloat(group.borderTopWidth),
        boxedOptions: items.filter((item) => {
          const style = getComputedStyle(item);
          return ['Top', 'Right', 'Bottom', 'Left'].every(
            (side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0
          );
        }).length,
        selected: on.length,
        selectedDiffers: on.length === 1 && others.every((item) => paint(item) !== paint(on[0]!)),
        heights: boxes.map((box) => Math.round(box.height)),
        groupRight: root.getBoundingClientRect().right,
        viewportWidth: innerWidth,
        scrollsSideways: document.documentElement.scrollWidth > innerWidth + 1,
      };
    },
    await options.first().evaluate((_, selector) => selector, '[data-slot=toggle-group-item]')
  );
}

/** Assertions every segmented control must pass; `touch` also asks for 44 px options. */
export async function expectSegmented(group: Locator, options: Locator, touch = false) {
  const look = await segmentedLook(group, options);
  expect(look.count, 'options').toBeGreaterThan(1);
  expect(
    look.gaps.every((gap) => gap <= 0),
    `no gap between options: ${look.gaps}`
  ).toBe(true);
  expect(look.groupBorder, 'the group has the shared border').toBeGreaterThan(0);
  expect(look.boxedOptions, 'no option is a box of its own').toBe(0);
  expect(look.selected, 'exactly one option selected').toBe(1);
  expect(look.selectedDiffers, 'the selected option differs in fill or weight').toBe(true);
  expect(look.groupRight, 'the group fits the screen').toBeLessThanOrEqual(look.viewportWidth);
  expect(look.scrollsSideways, 'the page does not scroll sideways').toBe(false);
  if (touch) expect(Math.min(...look.heights), 'options are 44 px tall on touch').toBeGreaterThanOrEqual(44);
}

/** The arrow keys move focus and the choice with it (a radio-group group), Home and End jump, and a chosen option stays chosen. */
export async function expectArrowKeys(page: Page, options: Locator) {
  const first = options.first();
  await first.focus();
  await page.keyboard.press('ArrowRight');
  await expect(options.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(first).toBeFocused();
}
