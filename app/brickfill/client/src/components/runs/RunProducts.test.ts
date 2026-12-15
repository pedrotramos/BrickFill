import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import type { RunItem } from '../../lib/runs';
import { RunProducts } from './RunProducts';

const item = (ean: string, over: Partial<RunItem> = {}): RunItem => ({
  ean,
  title: null,
  stage: 'SEARCH',
  state: 'QUEUED',
  errorCode: null,
  errorParams: null,
  creditsEstimated: 3,
  creditsActual: null,
  durationMs: null,
  jobRunUrl: null,
  attempt: 1,
  priority: 0,
  cancelRequested: false,
  stalled: false,
  stageAt: null,
  startedAt: null,
  finishedAt: null,
  ...over,
});

const render = (items: RunItem[]) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(RunProducts, { items })));

describe('RunProducts', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('lists every product of a run that is still running, with its name or GTIN and its state', () => {
    const html = render([
      item('7900000000011', { title: 'Kestrel Echo H8', state: 'RUNNING', stage: 'WRITE' }),
      item('7900000000028'),
    ]);
    expect(html).toContain('data-testid="run-products"');
    expect(html).toContain('Kestrel Echo H8');
    expect(html).toContain('data-testid="receipt-item-7900000000011"');
    expect(html).toContain('data-testid="receipt-item-7900000000028"');
    expect(html).toContain('7900000000028');
    expect(html).toContain('Running');
    expect(html).toContain('Queued');
  });

  it('shows the products of a finished run without a toggle to open them', () => {
    const html = render([item('7900000000011', { state: 'SUCCEEDED', stage: 'DONE' })]);
    expect(html).toContain('data-testid="receipt-item-7900000000011"');
    expect(html).not.toContain('run-receipt-toggle');
  });

  it('renders nothing without products', () => {
    expect(render([])).toBe('');
  });
});
