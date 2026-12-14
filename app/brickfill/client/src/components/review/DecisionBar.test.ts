import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DecisionBar } from './DecisionBar';

const render = (props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(DecisionBar, {
      blockers: [],
      blockerText: () => '',
      gate: { disabled: false, reason: null },
      busy: null,
      error: null,
      result: null,
      onJump: vi.fn(),
      onApprove: vi.fn(),
      onSkip: vi.fn(),
      skipDisabled: false,
      reject: {
        open: false,
        onOpenChange: vi.fn(),
        draft: { reason: null, note: '', suggestRule: false },
        onDraftChange: vi.fn(),
        onSubmit: vi.fn(),
        error: null,
        disabled: false,
      },
      nextRef: null,
      onNext: vi.fn(),
      onUndo: vi.fn(),
      ...props,
    } as never)
  );

const approveButton = (html: string) => /<button[^>]*data-testid="decision-approve"[^>]*>/.exec(html)?.[0] ?? '';

describe('DecisionBar while a value is being edited', () => {
  it('keeps Approve the primary, enabled action when nothing is being edited', () => {
    const button = approveButton(render());
    expect(button).not.toMatch(/\sdisabled=""/);
    expect(button).toContain('bg-primary');
  });

  it('demotes Approve (off, outline) and says why, so the edit bar is the one primary action', () => {
    const html = render({ editing: true });
    const button = approveButton(html);
    expect(button).toMatch(/\sdisabled=""/);
    expect(button).not.toContain('bg-primary');
    expect(html).toContain('Save or cancel the edit before approving.');
    // the same bar stays (Skip and Reject still work), so the page does not jump when the edit opens
    expect(html).toContain('data-testid="decision-skip"');
    expect(html).toContain('data-testid="decision-reject"');
  });
});
