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
