import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { ResumeChip } from './ResumeChip';
import type { Resume } from './shell-status';

const resume: Resume = { ean: '7900000001089', title: 'Kestrel Echo H8 Green, Wired', position: 16, total: 52 };

const render = (value: Resume | null) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ResumeChip, { resume: value })));

/** The entities React's server renderer writes, decoded in one pass so `&amp;lt;` stays `&lt;` (never `<`). */
const ENTITIES: Record<string, string> = { '&amp;': '&', '&quot;': '"', '&#x27;': "'", '&lt;': '<', '&gt;': '>' };
const decode = (text: string) => text.replace(/&(?:amp|quot|#x27|lt|gt);/g, (entity) => ENTITIES[entity]!);
const normalize = (text: string) => decode(text).replace(/\s+/g, ' ').trim().toLowerCase();

/** What a sighted user reads (the text of the link) and what a speech-input user must say (its accessible name). */
function names(markup: string) {
  const link = /<a\b([^>]*)>([\s\S]*)<\/a>/.exec(markup);
  if (!link) throw new Error('no link rendered');
  const label = /\saria-label="([^"]*)"/.exec(link[1]!)?.[1] ?? null;
  // a tag boundary separates words, as the browser's text of separate spans does
  const visible = normalize(link[2]!.replace(/<[^>]+>/g, ' '));
  return { visible, accessible: label === null ? visible : normalize(label) };
}

describe('ResumeChip (WCAG 2.5.3, label in name)', () => {
  for (const language of ['en', 'pt-BR', 'es']) {
    it(`${language}: the accessible name contains the visible text`, async () => {
      await i18n.changeLanguage(language);
      const { visible, accessible } = names(render(resume));
      expect(visible).toContain(normalize(resume.title!));
      expect(visible).toContain('16/52');
      expect(accessible).toContain(visible);
    });
  }

  it('still explains the position in words, as a description', async () => {
    await i18n.changeLanguage('en');
    expect(decode(render(resume))).toContain('title="Resume Kestrel Echo H8 Green, Wired, 16 of 52"');
  });

  it('reads a title with entity-like text back exactly once (no double unescaping)', async () => {
    await i18n.changeLanguage('en');
    const title = 'Cable &lt;2 m> & "pro"';
    const { visible, accessible } = names(render({ ...resume, title }));
    expect(visible).toContain(title.toLowerCase());
    expect(accessible).toContain(visible);
  });

  it('falls back to the GTIN without a title, and renders nothing without a resume', async () => {
    await i18n.changeLanguage('en');
    const { visible, accessible } = names(render({ ...resume, title: null }));
    expect(visible).toContain(resume.ean);
    expect(accessible).toContain(visible);
    expect(render(null)).toBe('');
  });
});
