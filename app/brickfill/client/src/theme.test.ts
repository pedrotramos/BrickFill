import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKFLOW_PRESENTATION, WORKFLOW_STATES } from './lib/workflow';

const css = fs.readFileSync(path.join(__dirname, 'index.css'), 'utf8');

/** Declarations (comments left out) of the first block opened by `opening`, one per line, in order. */
function block(opening: string) {
  const start = css.indexOf(opening);
  expect(start, opening).toBeGreaterThanOrEqual(0);
  const body = css.slice(start + opening.length, css.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Custom properties of a block as a map (`--name` → value). */
function properties(opening: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of block(opening).join('\n').split(';')) {
    const match = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(line);
    if (match) map.set(match[1], match[2]);
  }
  return map;
}

/** Every custom property a token reaches through var() chains, the token itself left out. */
function reaches(token: string, tokens: Map<string, string>, seen = new Set<string>()): Set<string> {
  for (const match of (tokens.get(token) ?? '').matchAll(/var\(\s*(--[\w-]+)/g)) {
    const next = match[1];
    if (seen.has(next)) continue;
    seen.add(next);
    reaches(next, tokens, seen);
  }
  return seen;
}

/** The tokens a customer accent replaces at runtime (lib/branding.ts), plus the derived hover step. */
const ACCENT = [
  '--primary',
  '--primary-foreground',
  '--primary-hover',
  '--ring',
  '--sidebar-primary',
  '--sidebar-ring',
  '--chart-1',
];

describe('index.css dark theme', () => {
  it('draws the same palette for the .dark class and for the system setting', () => {
    const forClass = block('.dark {');
    expect(forClass).toContain('color-scheme: dark;');
    expect(block(':root:not(.light) {')).toEqual(forClass);
  });
});

describe('workflow state tokens', () => {
  const light = properties(':root {');
  const dark = properties('.dark {');
  const merged = (theme: Map<string, string>) => new Map([...light, ...theme]);
  const stateTokens = WORKFLOW_STATES.flatMap((state) =>
    ['fg', 'bg', 'border'].map((part) => `--state-${WORKFLOW_PRESENTATION[state].token}-${part}`)
  );

  it('defines fg, bg and border for every state', () => {
    expect(stateTokens.filter((token) => !light.has(token))).toEqual([]);
  });

  it('never reaches the action color, in light or dark (One Blue Rule)', () => {
    for (const theme of [light, merged(dark)]) {
      const offenders = [...theme.keys()]
        .filter((token) => token.startsWith('--state-') || token.startsWith('--quality-'))
        .filter((token) => ACCENT.some((accent) => reaches(token, theme).has(accent)));
      expect(offenders).toEqual([]);
    }
  });

  it('resolves every var() a state token uses (no dangling reference)', () => {
    for (const theme of [light, merged(dark)]) {
      const missing = stateTokens.flatMap((token) => [...reaches(token, theme)].filter((name) => !theme.has(name)));
      expect(missing).toEqual([]);
    }
  });

  it('draws the published tag as a solid success fill with its own foreground in both themes', () => {
    expect(light.get('--state-published-bg')).toBe('var(--success)');
    expect(light.get('--state-published-fg')).toBe('var(--success-foreground)');
    expect(light.get('--success-foreground')).toBe('#ffffff');
    // white on the light dark-mode green fails contrast: dark mode prints the published label in ink
    expect(dark.get('--success-foreground')).toBe('#11171c');
  });

  it('defines the quality pairs, the crop highlight, the content font and the motion tokens', () => {
    for (const token of [
      '--quality-good-fg',
      '--quality-good-bg',
      '--quality-check-fg',
      '--quality-check-bg',
      '--quality-poor-fg',
      '--quality-poor-bg',
      '--highlight-crop',
      '--font-content',
      '--motion-fast',
      '--motion-base',
      '--motion-wipe',
      '--motion-done',
    ]) {
      expect(light.has(token), token).toBe(true);
    }
    expect(light.get('--font-content')).not.toMatch(/url\(|Source Serif/);
  });
});
