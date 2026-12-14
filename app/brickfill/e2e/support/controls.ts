import type { Locator, Page } from '@playwright/test';

/*
 * Contrast of the shared form controls (checkbox, radio, switch) as the browser paints them: computed styles, composited
 * over what is behind them, in every state. axe cannot see this (a checked box with a dark tick on a dark fill passes
 * it), and the token table cannot either: the bug that put a dark tick on a near-black box was a CSS rule of our own
 * overriding AppKit's checked fill, which only a measurement of the real element shows.
 */

export type ControlState = 'unchecked' | 'checked' | 'indeterminate';
export type Interaction = 'rest' | 'hover' | 'focus' | 'disabled';

export interface ControlLook {
  /** The visible edge of the control against what is behind it: the better of its border and its fill. */
  edge: number;
  /** The mark (tick, dot, thumb) against the fill it sits on; null when the state draws no mark. */
  mark: number | null;
}

export const MIN_MARK = 4.5;
export const MIN_EDGE = 3;
/** The thumb of a switch that is off is a shape, not a glyph: 1.4.11 asks 3:1. */
export const MIN_THUMB_OFF = 3;

/**
 * Forces `state` and `interaction` on a live control and measures it. The state is set as the attribute Radix writes,
 * on an element that already draws its indicator (a checked box stands in for the indeterminate one), so the CSS that
 * answers `[data-state]` and `:disabled` is the one under test. Transitions are switched off so a measurement is not a
 * frame of a fade.
 */
export async function measureControl(
  page: Page,
  control: Locator,
  options: { state: ControlState; interaction: Interaction; kind: 'checkbox' | 'radio' | 'switch' }
): Promise<ControlLook> {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
  const { state, interaction, kind } = options;
  await control.evaluate(
    (node, args) => {
      const root = node as HTMLButtonElement;
      root.disabled = false;
      root.setAttribute('data-state', args.state === 'indeterminate' ? 'indeterminate' : args.state);
      root.querySelector('[data-slot=switch-thumb]')?.setAttribute('data-state', args.state);
    },
    { state }
  );
  await page.mouse.move(0, 0);
  if (interaction === 'hover') await control.hover({ force: true });
  if (interaction === 'focus') {
    // the ring is :focus-visible, which a keyboard user gets and a click does not
    await page.keyboard.press('Shift');
    await control.focus();
  } else {
    await control.evaluate((node) => (node as HTMLElement).blur());
  }
  if (interaction === 'disabled') await control.evaluate((node) => ((node as HTMLButtonElement).disabled = true));
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  );

  return control.evaluate(
    (node, args) => {
      type Rgba = [number, number, number, number];
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      /** Any CSS color (rgb, color-mix, oklch) as sRGB plus alpha, by painting one pixel. */
      const parse = (css: string): Rgba => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = '#000';
        context.fillStyle = css;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
        return [r!, g!, b!, a! / 255];
      };
      const over = (top: Rgba, under: Rgba): Rgba => {
        const alpha = top[3] + under[3] * (1 - top[3]);
        if (alpha === 0) return [0, 0, 0, 0];
        const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / alpha;
        return [mix(0), mix(1), mix(2), alpha];
      };
      const luminance = ([r, g, b]: Rgba) => {
        const [lr, lg, lb] = [r, g, b].map((part) => {
          const v = part / 255;
          return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        }) as [number, number, number];
        return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
      };
      const ratio = (a: Rgba, b: Rgba) => {
        const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
        return (hi + 0.05) / (lo + 0.05);
      };
      /** What is behind the control: every ancestor's background, painted from the page down. */
      const surfaceOf = (element: Element): Rgba => {
        const chain: Element[] = [];
        for (let cursor = element.parentElement; cursor; cursor = cursor.parentElement) chain.unshift(cursor);
        return chain.reduce<Rgba>(
          (under, ancestor) => over(parse(getComputedStyle(ancestor).backgroundColor), under),
          [255, 255, 255, 1]
        );
      };
      /** A color seen through the control's own opacity (a disabled control is drawn at half). */
      const faded = (color: Rgba, opacity: number, surface: Rgba): Rgba =>
        over([color[0], color[1], color[2], color[3] * opacity], surface);

      const root = node as HTMLElement;
      const style = getComputedStyle(root);
      const opacity = Number(style.opacity);
      const surface = surfaceOf(root);
      const fill = over(parse(style.backgroundColor), surface);
      const fillSeen = faded(parse(style.backgroundColor), opacity, surface);
      const borderWidth = parseFloat(style.borderTopWidth);
      const borderSeen =
        borderWidth > 0 && style.borderTopStyle !== 'none'
          ? faded(over(parse(style.borderTopColor), fill), opacity, surface)
          : fillSeen;
      const edge = Math.max(ratio(borderSeen, surface), ratio(fillSeen, surface));

      let mark: number | null = null;
      if (args.kind === 'checkbox') {
        const tick = root.querySelector('svg');
        if (tick && args.state !== 'unchecked') {
          mark = ratio(faded(parse(getComputedStyle(tick).color), opacity, surface), fillSeen);
        }
      } else if (args.kind === 'radio') {
        const dot = root.querySelector('svg');
        if (dot) {
          const dotColor = parse(getComputedStyle(dot.querySelector('circle') ?? dot).fill);
          mark = ratio(faded(dotColor, opacity, surface), fillSeen);
        }
      } else {
        const thumb = root.querySelector('[data-slot=switch-thumb]')!;
        mark = ratio(faded(parse(getComputedStyle(thumb).backgroundColor), opacity, surface), fillSeen);
      }
      return { edge, mark };
    },
    { state, kind }
  );
}

/** One line per control, state and interaction that falls under its minimum; empty when every one passes. */
export async function controlFailures(
  page: Page,
  label: string,
  control: Locator,
  kind: 'checkbox' | 'radio' | 'switch',
  states: ControlState[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const state of states) {
    for (const interaction of ['rest', 'hover', 'focus', 'disabled'] as const) {
      const look = await measureControl(page, control, { state, interaction, kind });
      const markMin = kind === 'switch' && state === 'unchecked' ? MIN_THUMB_OFF : MIN_MARK;
      const where = `${label} ${state} ${interaction}`;
      if (look.edge < MIN_EDGE) failures.push(`${where}: edge ${look.edge.toFixed(2)}:1 < ${MIN_EDGE}`);
      if (look.mark !== null && look.mark < markMin)
        failures.push(`${where}: mark ${look.mark.toFixed(2)}:1 < ${markMin}`);
    }
  }
  return failures;
}
