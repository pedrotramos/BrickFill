import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * The primary action must read (WCAG 1.4.3, 4.5:1) in both themes, in every state it is drawn in: at rest, on hover, and
 * while it fades in from disabled. Axe samples what the browser paints at that instant, so a button that animates its
 * opacity is checked at 0.9 of a blue over white: the token passes (5.08:1) and the half-faded frame does not (4.33:1).
 * Contrast is therefore pinned twice: the token pairs here, and the rule that buttons never animate opacity.
 */

const css = fs.readFileSync(path.join(__dirname, 'index.css'), 'utf8');

function properties(opening: string): Map<string, string> {
  const start = css.indexOf(opening);
  expect(start, opening).toBeGreaterThanOrEqual(0);
  const body = css.slice(start + opening.length, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  const map = new Map<string, string>();
  for (const declaration of body.split(';')) {
    const match = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(declaration);
    if (match) map.set(match[1]!, match[2]!);
  }
  return map;
}

function channel(hex: string, offset: number): number {
  const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  expect(hex, 'a #rrggbb color').toMatch(/^#[0-9a-f]{6}$/i);
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

const light = properties(':root {');
const dark = new Map([...light, ...properties('.dark {')]);
const pairs: [string, string][] = [
  ['--primary', '--primary-foreground'],
  ['--primary-hover', '--primary-foreground'],
  ['--sidebar-primary', '--sidebar-primary-foreground'],
];

describe('the primary action reads in both themes', () => {
  for (const [name, theme] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    for (const [background, foreground] of pairs) {
      it(`${name}: ${foreground} on ${background} is at least 4.5:1`, () => {
        const ratio = contrast(theme.get(foreground)!, theme.get(background)!);
        expect(ratio, `${foreground} on ${background}: ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it('computes contrast the WCAG way', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 1);
    expect(contrast('#ffffff', '#2272b4')).toBeCloseTo(5.08, 1);
    // the same blue at 90% over white, what axe saw mid-fade: below the line
    expect(contrast('#ffffff', '#347eba')).toBeLessThan(4.5);
  });
});

describe('buttons do not fade through a low-contrast frame', () => {
  it('animate colours and shadows but never opacity (AppKit animates "all", which includes it)', () => {
    const rule = /\[data-slot='button'\]\s*\{([^}]*)\}/g;
    const declared = [...css.matchAll(rule)]
      .map((match) => /transition-property\s*:\s*([^;]+);/.exec(match[1]!)?.[1])
      .filter((value): value is string => Boolean(value));
    expect(declared.length, "a [data-slot='button'] rule with transition-property").toBeGreaterThan(0);
    for (const value of declared) {
      expect(value).not.toMatch(/\ball\b/);
      expect(value).not.toMatch(/\bopacity\b/);
    }
  });
});

/**
 * Every kind of interactive element, however a component renders it (a Radix trigger replaces its Button's slot). The
 * one list both index.css rules are checked against: the colours-only transition and the coarse-pointer 44px minimum.
 * Links are the one kind with their own touch rule (an inline link grows its hit area with padding, not min-height).
 */
const INTERACTIVE_KINDS = [
  'button',
  "[role='button']",
  "[role='tab']",
  "[role='combobox']",
  "[role='option']",
  "[role='menuitem']",
  'summary',
  'a[href]',
  "[data-slot$='trigger']",
  "[data-slot='button']",
];
const LINK = 'a[href]';
const sorted = (items: Iterable<string>) => [...new Set(items)].sort();

/** The selector lists of the rules in `css` whose body declares `property`, with that declaration's value. */
function rulesDeclaring(property: string): { selectors: string[]; value: string }[] {
  const found: { selectors: string[]; value: string }[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+)`).exec(match[2]!)?.[1];
    if (!value) continue;
    const selectors = match[1]!
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((selector) => selector.trim())
      .filter(Boolean);
    found.push({ selectors, value: value.trim() });
  }
  return found;
}

describe('no interactive element fades, whatever it renders as', () => {
  for (const kind of INTERACTIVE_KINDS) {
    it(`${kind} animates colours and shadows, never opacity or "all"`, () => {
      const rules = rulesDeclaring('transition-property').filter((rule) => rule.selectors.includes(kind));
      expect(rules.length, `a transition-property rule for ${kind}`).toBeGreaterThan(0);
      for (const rule of rules) {
        expect(rule.value).not.toMatch(/\ball\b/);
        expect(rule.value).not.toMatch(/\bopacity\b/);
      }
    });
  }
});

/** The selectors of the rule whose comment-free selector list contains `marker` and whose body matches `body`. */
function ruleSelectors(text: string, marker: string, body: RegExp): string[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const match = [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (item) => body.test(item[2]!) && item[1]!.split(',').some((selector) => selector.trim() === marker)
  );
  return match
    ? match[1]!
        .split(',')
        .map((selector) => selector.trim())
        .filter(Boolean)
    : [];
}

describe('one list of interactive kinds for both rules', () => {
  const coarse = css.slice(css.indexOf('@media (pointer: coarse)'));
  const transition = ruleSelectors(
    css.slice(0, css.indexOf('@media (pointer: coarse)')),
    'button',
    /transition-property\s*:/
  );
  const touch = ruleSelectors(coarse, 'button', /min-height\s*:\s*44px/);

  it('the colours-only transition covers exactly the interactive kinds', () => {
    expect(sorted(transition)).toEqual(sorted(INTERACTIVE_KINDS));
  });

  it('the coarse-pointer 44px rule covers exactly the same kinds (links have their own hit-area rule)', () => {
    expect(sorted(touch)).toEqual(sorted(INTERACTIVE_KINDS.filter((kind) => kind !== LINK)));
    expect(coarse).toMatch(/a\[href\][^{]*\{[^}]*padding-block:\s*1[5-9]px/);
  });

  it('a kind in one rule is in the other', () => {
    expect(sorted(transition.filter((kind) => kind !== LINK))).toEqual(sorted(touch));
  });
});
