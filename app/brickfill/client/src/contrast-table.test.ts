import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIN_TEXT, MIN_UI, markdown, rows } from './lib/contrast';

/*
 * Every foreground and background pair the app draws, in light and dark, against WCAG 2.2 AA: 4.5:1 for text (1.4.3),
 * 3:1 for the edge of a control, a focus ring and a chart series (1.4.11). The same table is printed in docs/ui.md;
 * after a token change run `UPDATE_UI_DOC=1 npx vitest run client/src/contrast-table.test.ts` to rewrite it.
 */

const css = fs.readFileSync(path.join(__dirname, 'index.css'), 'utf8');
const doc = path.resolve(__dirname, '../../../../docs/ui.md');
const START = '<!-- contrast-table:start -->';
const END = '<!-- contrast-table:end -->';

/** The tokens no pair covers: drawn nowhere today (docs/ui.md "Contrast"), so using one needs a pair above first. */
const UNCHECKED = /--chart-[2-5]|(?:bg|text|fill|stroke)-chart-[2-5]/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(tsx?|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('contrast of the color tokens', () => {
  const all = rows(css);

  it('keeps every pair at or above its minimum, in light and in dark', () => {
    const failing = all.flatMap((row) =>
      (['light', 'dark'] as const)
        .filter((theme) => row[theme] < row.min)
        .map((theme) => `${row.use} (${row.fg} on ${row.bg}) ${theme}: ${row[theme].toFixed(2)} < ${row.min}`)
    );
    expect(failing).toEqual([]);
  });

  it('uses only the two WCAG minimums (4.5 text, 3 for non-text and large text)', () => {
    expect(new Set(all.map((row) => row.min))).toEqual(new Set([MIN_TEXT, MIN_UI]));
  });

  it('covers the eight workflow state tags and the three image verdicts', () => {
    expect(all.filter((row) => row.use.startsWith('State tag:'))).toHaveLength(8);
    expect(all.filter((row) => row.use.startsWith('Image quality:'))).toHaveLength(3);
  });

  it('draws no chart series color that has no pair in the table', () => {
    const used = sources(__dirname)
      .filter((file) => !file.endsWith('index.css') && !file.endsWith('contrast.ts'))
      .filter((file) => UNCHECKED.test(fs.readFileSync(file, 'utf8')));
    expect(used.map((file) => path.relative(__dirname, file))).toEqual([]);
  });

  it('is the table printed in docs/ui.md', () => {
    const table = markdown(all);
    const current = fs.readFileSync(doc, 'utf8');
    const start = current.indexOf(START);
    const end = current.indexOf(END);
    expect(start, `${START} in docs/ui.md`).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const wanted = `${START}\n\n${table}\n\n`;
    if (process.env.UPDATE_UI_DOC === '1') {
      fs.writeFileSync(doc, current.slice(0, start) + wanted + current.slice(end));
      return;
    }
    expect(
      current.slice(start, end),
      'docs/ui.md contrast table is stale: run UPDATE_UI_DOC=1 (see the test header)'
    ).toBe(wanted);
  });
});
