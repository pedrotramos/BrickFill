/*
 * WCAG contrast of the color pairs the app draws (docs/ui.md "Contrast"). Pure functions over the text of index.css:
 * contrast-table.test.ts fails a pair under its minimum and checks that docs/ui.md shows this table, so a token change
 * cannot ship without the table being read.
 */

export type Theme = Map<string, string>;

/** Custom properties declared by the block that starts at `opening` (comments left out). */
export function tokens(css: string, opening: string): Theme {
  const start = css.indexOf(opening);
  if (start < 0) throw new Error(`index.css has no block "${opening}"`);
  const body = css.slice(start + opening.length, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  const map: Theme = new Map();
  for (const declaration of body.split(';')) {
    const match = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(declaration);
    if (match) map.set(match[1]!, match[2]!);
  }
  return map;
}

/** The light theme is `:root`; the dark one is `.dark` over it (tokens it does not redeclare are inherited). */
export function themes(css: string): { light: Theme; dark: Theme } {
  const light = tokens(css, ':root {');
  return { light, dark: new Map([...light, ...tokens(css, '.dark {')]) };
}

/** A token's #rrggbb value, following var() references. */
export function resolve(name: string, theme: Theme, seen = new Set<string>()): string {
  const value = theme.get(name);
  if (value === undefined) throw new Error(`token ${name} is not defined`);
  if (seen.has(name)) throw new Error(`token ${name} refers to itself`);
  const reference = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value);
  if (reference) return resolve(reference[1]!, theme, new Set(seen).add(name));
  if (value === 'transparent') return value;
  if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`token ${name} is "${value}", not a #rrggbb color`);
  return value.toLowerCase();
}

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)) as Rgb;
const hex = (value: Rgb) => `#${value.map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`;

/** `foreground` at `alpha` laid over `background`: how `bg-destructive/60` is painted. */
export function over(foreground: string, alpha: number, background: string): string {
  const [f, b] = [rgb(foreground), rgb(background)];
  return hex(f.map((part, index) => part * alpha + b[index]! * (1 - alpha)) as Rgb);
}

function luminance(color: string): number {
  const [r, g, b] = rgb(color).map((part) => {
    const value = part / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/** WCAG 1.4.3 for text, 1.4.11 for the edge of a control, a focus ring or a state icon. */
export const MIN_TEXT = 4.5;
export const MIN_UI = 3;

export interface Pair {
  /** What the pair is used for. */
  use: string;
  fg: string;
  bg: string;
  min: number;
  /** The surface a transparent `bg` sits on. */
  under?: string;
  /** `bg-destructive/60` style: the background token is painted at this opacity over `under`. */
  bgAlpha?: number;
  /** The foreground is a literal (AppKit's `text-white`), not a token. */
  fgLiteral?: string;
}

const STATES = ['not-enriched', 'enriching', 'awaiting', 'in-review', 'approved', 'published', 'reopened', 'rejected'];

export const PAIRS: Pair[] = [
  { use: 'Body text', fg: '--foreground', bg: '--background', min: MIN_TEXT },
  { use: 'Card text', fg: '--card-foreground', bg: '--card', min: MIN_TEXT },
  { use: 'Popover and dialog text', fg: '--popover-foreground', bg: '--popover', min: MIN_TEXT },
  { use: 'Secondary text on the page', fg: '--muted-foreground', bg: '--background', min: MIN_TEXT },
  { use: 'Secondary text on a card', fg: '--muted-foreground', bg: '--card', min: MIN_TEXT },
  { use: 'Secondary text on an inset panel or table header', fg: '--muted-foreground', bg: '--muted', min: MIN_TEXT },
  { use: 'Secondary text on the sidebar', fg: '--muted-foreground', bg: '--sidebar', min: MIN_TEXT },
  { use: 'Text on a secondary surface', fg: '--secondary-foreground', bg: '--secondary', min: MIN_TEXT },
  { use: 'Primary action label', fg: '--primary-foreground', bg: '--primary', min: MIN_TEXT },
  { use: 'Primary action label on hover', fg: '--primary-foreground', bg: '--primary-hover', min: MIN_TEXT },
  { use: 'Selected row and hovered control text', fg: '--accent-foreground', bg: '--accent', min: MIN_TEXT },
  { use: 'Link and action text on the page', fg: '--primary', bg: '--background', min: MIN_TEXT },
  { use: 'Sidebar text', fg: '--sidebar-foreground', bg: '--sidebar', min: MIN_TEXT },
  { use: 'Active sidebar item', fg: '--sidebar-accent-foreground', bg: '--sidebar-accent', min: MIN_TEXT },
  { use: 'Error text', fg: '--destructive', bg: '--background', min: MIN_TEXT },
  { use: 'Error text on a card', fg: '--destructive', bg: '--card', min: MIN_TEXT },
  { use: 'Error text on its soft surface', fg: '--destructive', bg: '--danger-soft', min: MIN_TEXT },
  { use: 'Success text', fg: '--success', bg: '--background', min: MIN_TEXT },
  { use: 'Warning text', fg: '--warning', bg: '--background', min: MIN_TEXT },
  { use: 'Success text on its soft surface', fg: '--success', bg: '--success-soft', min: MIN_TEXT },
  { use: 'Warning text on its soft surface', fg: '--warning', bg: '--warning-soft', min: MIN_TEXT },
  { use: 'Info text on its soft surface', fg: '--info', bg: '--info-soft', min: MIN_TEXT },
  ...STATES.map((state) => ({
    use: `State tag: ${state}`,
    fg: `--state-${state}-fg`,
    bg: `--state-${state}-bg`,
    min: MIN_TEXT,
    under: '--background',
  })),
  { use: 'Image quality: good', fg: '--quality-good-fg', bg: '--quality-good-bg', min: MIN_TEXT },
  { use: 'Image quality: check', fg: '--quality-check-fg', bg: '--quality-check-bg', min: MIN_TEXT },
  { use: 'Image quality: poor', fg: '--quality-poor-fg', bg: '--quality-poor-bg', min: MIN_TEXT },
  {
    use: 'Destructive button label (AppKit: white on destructive, 60% over the dialog in dark)',
    fg: '--destructive-foreground',
    fgLiteral: '#ffffff',
    bg: '--destructive',
    bgAlpha: 1,
    under: '--popover',
    min: MIN_TEXT,
  },
  { use: 'Field outline on the page', fg: '--input', bg: '--background', min: MIN_UI },
  { use: 'Field outline on an inset panel', fg: '--input', bg: '--muted', min: MIN_UI },
  { use: 'Checkbox, radio and switch edge on a card', fg: '--input', bg: '--card', min: MIN_UI },
  { use: 'Checkbox, radio and switch edge on a popover or dialog', fg: '--input', bg: '--popover', min: MIN_UI },
  { use: 'Radio dot on a card', fg: '--primary', bg: '--card', min: MIN_TEXT },
  { use: 'Radio dot on a popover or dialog', fg: '--primary', bg: '--popover', min: MIN_TEXT },
  { use: 'Disabled checkbox or radio: mark on its quiet fill', fg: '--muted-foreground', bg: '--muted', min: MIN_TEXT },
  { use: 'Disabled switch: thumb on its track', fg: '--background', bg: '--muted-foreground', min: MIN_TEXT },
  { use: 'Focus ring on the page', fg: '--ring', bg: '--background', min: MIN_UI },
  { use: 'Focus ring on a card', fg: '--ring', bg: '--card', min: MIN_UI },
  { use: 'Focus ring on the sidebar', fg: '--sidebar-ring', bg: '--sidebar', min: MIN_UI },
  { use: 'Primary fill against the page (button edge)', fg: '--primary', bg: '--background', min: MIN_UI },
  { use: 'Published tag fill against the page', fg: '--state-published-bg', bg: '--background', min: MIN_UI },
];

export interface Row {
  use: string;
  fg: string;
  bg: string;
  min: number;
  light: number;
  dark: number;
}

/** The ratio of one pair in one theme. */
export function ratio(pair: Pair, theme: Theme): number {
  const under = resolve(pair.under ?? '--background', theme);
  const background = resolve(pair.bg, theme);
  const painted = background === 'transparent' ? under : over(background, pair.bgAlpha ?? 1, under);
  const foreground = pair.fgLiteral && !theme.has(pair.fg) ? pair.fgLiteral : resolve(pair.fg, theme);
  return contrast(foreground === 'transparent' ? under : foreground, painted);
}

export function rows(css: string): Row[] {
  const { light, dark } = themes(css);
  return PAIRS.map((pair) => {
    // AppKit paints the destructive button at 60% over its surface in dark only
    const darkPair = pair.fgLiteral ? { ...pair, bgAlpha: 0.6 } : pair;
    return {
      use: pair.use,
      fg: pair.fgLiteral && !light.has(pair.fg) ? pair.fgLiteral : pair.fg,
      bg: pair.bg,
      min: pair.min,
      light: ratio(pair, light),
      dark: ratio(darkPair, dark),
    };
  });
}

/** The table printed in docs/ui.md. */
export function markdown(all: Row[]): string {
  const fixed = (value: number) => `${value.toFixed(2)}:1`;
  const lines = ['| Use | Foreground | Background | Min | Light | Dark |', '|---|---|---|---|---|---|'];
  for (const row of all) {
    const mark = (value: number) => `${fixed(value)}${value >= row.min ? '' : ' ✗'}`;
    lines.push(
      `| ${row.use} | \`${row.fg}\` | \`${row.bg}\` | ${row.min}:1 | ${mark(row.light)} | ${mark(row.dark)} |`
    );
  }
  return lines.join('\n');
}
