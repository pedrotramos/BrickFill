import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import type { RunItem } from '../../lib/runs';
import { previewOf } from '../../lib/runs';
import { RunProductsPreview } from './RunProductsPreview';

const item = (ean: string, title: string | null = null): RunItem => ({
  ean,
  title,
  stage: 'SEARCH',
  state: 'QUEUED',
  errorCode: null,
  creditsEstimated: 3,
  creditsActual: null,
  durationMs: null,
  jobRunUrl: null,
  attempt: 1,
  cancelRequested: false,
  stalled: false,
});

const render = (items: RunItem[] | null, runId = 'r1') =>
  renderToStaticMarkup(createElement(RunProductsPreview, { items, runId }));

describe('previewOf', () => {
  it('takes the first three names, falls back to the GTIN, and counts the rest', () => {
    const preview = previewOf([item('1', 'A'), item('2', '  '), item('3', 'C'), item('4', 'D'), item('5')]);
    expect(preview.names).toEqual(['A', '2', 'C']);
    expect(preview.more).toBe(2);
  });

  it('has no rest when everything fits', () => {
    expect(previewOf([item('1', 'A')])).toEqual({ names: ['A'], more: 0 });
  });
});

describe('RunProductsPreview', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('shows up to three names and "+N" for the rest', () => {
    const html = render([item('1', 'Kestrel Echo'), item('2'), item('3', 'Tern'), item('4', 'Hidden'), item('5')]);
    expect(html).toContain('data-testid="run-preview-r1"');
    expect(html).toContain('Kestrel Echo');
    expect(html).toContain('Tern');
    expect(html).not.toContain('Hidden');
    expect(html).toContain('+2');
  });

  it('shows no "+N" when all products fit', () => {
    expect(render([item('1', 'A'), item('2', 'B')])).not.toContain('+');
  });

  it('reserves its line while items are not loaded, so the card does not jump', () => {
    const html = render(null);
    expect(html).toContain('data-testid="run-preview-r1"');
    expect(html).toContain('min-h-');
  });
});
