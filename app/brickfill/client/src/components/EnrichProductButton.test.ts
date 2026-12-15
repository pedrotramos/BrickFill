import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import type { EnrichmentRequest } from '../lib/enrichment';
import { EnrichRunning } from './EnrichProductButton';

const request = (over: Partial<EnrichmentRequest> = {}): EnrichmentRequest => ({
  id: '42',
  runId: null,
  eans: ['7900000000011'],
  requestedBy: '',
  requestedAt: null,
  state: 'RUNNING',
  runUrl: null,
  message: null,
  ...over,
});

const render = (value: EnrichmentRequest) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(EnrichRunning, { request: value })));

describe('EnrichRunning', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('has an in-app link to the run while it is open', () => {
    const html = render(request());
    expect(html).toContain('href="/runs/42"');
    expect(html).toContain('View run');
  });

  it('keeps the external job link when the run has one', () => {
    const html = render(request({ runUrl: 'https://example.cloud.databricks.com/jobs/1/runs/2' }));
    expect(html).toContain('href="/runs/42"');
    expect(html).toContain('href="https://example.cloud.databricks.com/jobs/1/runs/2"');
  });
});
