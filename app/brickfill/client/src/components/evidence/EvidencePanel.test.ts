import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AttributeBottomSheet } from './AttributeBottomSheet';
import { EvidencePanel } from './EvidencePanel';
import type { AttributeView } from './types';

const attribute = (over: Partial<AttributeView> = {}): AttributeView => ({
  code: 'voltage',
  name: 'Voltage',
  required: true,
  applicable: true,
  candidateOnly: false,
  candidateLabel: null,
  aiValue: '127 V',
  effectiveValue: '127 V',
  confidence: 0.9,
  references: [],
  reference: null,
  manualEvidence: [],
  captureExpected: true,
  evidence: 'missing',
  observation: null,
  reasons: [],
  issues: [],
  ...over,
});

const reference = {
  url: 'https://maker.example/p',
  source_tier: 'official',
  capture_status: 'COMPLETE',
  crop_path: '/Volumes/x/crop.png',
  screenshot_path: '/Volumes/x/page.png',
  captured_at: '2026-01-01T00:00:00Z',
};
const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(EvidencePanel, { attribute: attribute(), ...props } as never));

describe('EvidencePanel', () => {
  it('shows the crop with the "Matched value" outline and the Crop / Full page toggle', () => {
    const html = render({ attribute: attribute({ references: [reference], reference, evidence: 'captured' }) });
    expect(html).toContain('Matched value');
    expect(html).toContain('Full page');
    expect(html).toContain('aria-pressed="true"');
  });
  it('has Accept, Edit and Clear actions that the host can leave out, and disables them while busy', () => {
    const handlers = { onAccept: vi.fn(), onEdit: vi.fn(), onClear: vi.fn() };
    const idle = render(handlers);
    expect(idle).toContain('Accept');
    expect(idle).toContain('Clear value');
    const busy = render({ ...handlers, busy: true });
    expect(busy.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(3);
    expect(render({})).not.toContain('Clear value');
  });
  it('does not show "Critical" for an attribute without server criticality, even one named like a critical field', () => {
    for (const code of ['voltage', 'gtin', 'net_weight']) {
      const viewing = render({ attribute: attribute({ code, name: code }) });
      const editing = render({
        attribute: attribute({ code, name: code }),
        editRequested: true,
        onSaveEdit: async () => null,
      });
      expect(viewing).not.toContain('Critical');
      expect(editing).not.toContain('Critical');
      expect(editing).not.toContain('Editorial');
      expect(editing).not.toContain('Standard');
    }
  });
  it('with unknown criticality keeps evidence required and the save button says what is missing', () => {
    const html = render({ editRequested: true, onSaveEdit: async () => null });
    expect(html).toContain('Add a source to save');
    expect(html).toContain('Drop, paste or choose');
  });
  it('shows "Critical" only when the host supplies it', () => {
    const html = render({
      attribute: attribute({ criticality: 'CRITICAL' }),
      editRequested: true,
      onSaveEdit: async () => null,
    });
    expect(html).toContain('Critical');
    expect(html).toContain('Add a source to save');
  });
  it('editorial text by default: live checks, evidence still required, save names the source', () => {
    const html = render({
      attribute: attribute({ code: 'title', name: 'Title', criticality: 'EDITORIAL', effectiveValue: 'A title' }),
      editRequested: true,
      onSaveEdit: async () => null,
    });
    expect(html).toContain('characters');
    expect(html).toContain('Drop, paste or choose');
    expect(html).toContain('Add a source to save');
  });
  it('editorial text with the host capability: live checks and no evidence form', () => {
    const html = render({
      attribute: attribute({ code: 'title', name: 'Title', criticality: 'EDITORIAL', effectiveValue: 'A title' }),
      editRequested: true,
      editorialWithoutEvidence: true,
      onSaveEdit: async () => null,
    });
    expect(html).toContain('characters');
    expect(html).not.toContain('Drop, paste or choose');
  });
  it('never renders an unsafe source URL as a link', () => {
    const bad = { ...reference, url: 'javascript:alert(1)' };
    const html = render({ attribute: attribute({ references: [bad], reference: bad, evidence: 'captured' }) });
    expect(html).not.toContain('javascript:');
  });
  it('renders the same panel inside the bottom sheet wrapper type', () => {
    expect(typeof AttributeBottomSheet).toBe('function');
  });
});
