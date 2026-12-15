import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { EnrichConfirmDialog } from './EnrichConfirmDialog';

/**
 * The client tests run in a Node environment with no DOM, so the dialog cannot be clicked here: the click-through to
 * `/runs/<id>` is covered by the enrichment e2e spec ("confirming one product / a batch lands on its run"), and
 * `followStartedRun` has its own unit test. These two keep the wiring from being dropped unnoticed.
 */
describe('EnrichConfirmDialog confirmation wiring', () => {
  const source = readFileSync(new URL('./EnrichConfirmDialog.tsx', import.meta.url), 'utf8');

  it('hands the created request to followStartedRun with the router navigate and the onStarted callback', () => {
    expect(source).toMatch(/followStartedRun\(\s*created,\s*\{[^}]*onStarted[^}]*navigate[^}]*\}\s*\)/s);
    expect(source).toMatch(/const navigate = useNavigate\(\)/);
  });

  it('no longer calls onStarted by itself (the navigation would be skipped)', () => {
    expect(source).not.toMatch(/\bonStarted\(toEnrichmentRequest/);
  });

  it('mounts closed inside a router (it reads the router context)', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(EnrichConfirmDialog, { eans: [], onClose: () => undefined, onStarted: () => undefined })
      )
    );
    expect(html).toBe('');
  });
});
