import { describe, expect, it } from 'vitest';
import { resources } from '../../i18n/resources';
import type { MessageTree } from '../../i18n/translator';
import { SHORTCUTS } from '../../lib/shortcuts';
import {
  BOTTOM_TABS,
  LEGACY_REDIRECTS,
  NAV_GROUPS,
  NAV_ITEMS,
  formatNavCount,
  legacyTarget,
  paletteGtin,
} from './navigation';

describe('navigation', () => {
  it('has seven destinations in two groups: Work 4, Configure 3, in serial-position order', () => {
    expect(NAV_GROUPS.map((group) => [group.id, group.items.map((item) => item.id)])).toEqual([
      ['work', ['overview', 'review', 'catalog', 'runs']],
      ['configure', ['rules', 'team', 'audit']],
    ]);
    expect(NAV_ITEMS.map((item) => item.to)).toEqual([
      '/',
      '/review',
      '/catalog',
      '/runs',
      '/rules',
      '/team',
      '/audit',
    ]);
  });

  it('labels every destination and group in every language', () => {
    for (const language of ['en', 'pt-BR', 'es'] as const) {
      const tree = resources[language].common;
      for (const key of [...NAV_ITEMS.map((item) => item.labelKey), ...NAV_GROUPS.map((group) => group.labelKey)]) {
        const label = key
          .split(':')[1]
          .split('.')
          .reduce<unknown>((node, part) => (node as MessageTree)?.[part], tree);
        expect(typeof label, `${language} ${key}`).toBe('string');
        // nav label budget for pt/es (ui-spec §6.5)
        expect((label as string).length, `${language} ${key}`).toBeLessThanOrEqual(22);
      }
    }
  });

  it('calls the review destination "Conferência" in pt-BR (decision D2)', () => {
    expect((resources['pt-BR'].common.nav as MessageTree).review).toBe('Conferência');
  });

  it('keeps four destinations and a More sheet on the phone tab bar', () => {
    expect(BOTTOM_TABS).toEqual(['overview', 'review', 'catalog', 'runs']);
  });

  it('gives each g-sequence shortcut a destination', () => {
    for (const item of NAV_ITEMS.filter((nav) => nav.shortcut)) {
      expect(
        SHORTCUTS.some((def) => def.id === item.shortcut),
        item.id
      ).toBe(true);
    }
  });
});

describe('legacy routes resolve', () => {
  it.each([
    ['/catalog/7891234567895', '', '', '/review/7891234567895'],
    ['/catalog/7891234567895', '?tab=review', '#title', '/review/7891234567895?tab=review#title'],
    ['/settings', '', '', '/rules?section=settings'],
    ['/settings/', '', '', '/rules?section=settings'],
    ['/templates', '', '', '/rules?section=templates'],
    ['/templates/new', '', '', '/rules/templates/new'],
    ['/templates/abc-123', '?x=1', '', '/rules/templates/abc-123?x=1'],
    ['/attributes', '?category=TV', '', '/rules?category=TV&section=attributes'],
    ['/instructions', '', '', '/rules?section=instructions'],
  ])('%s%s%s → %s', (pathname, search, hash, target) => {
    expect(legacyTarget(pathname, search, hash)).toBe(target);
  });

  it('keeps hostile path parts inside one encoded segment', () => {
    expect(legacyTarget('/catalog/..%2F..%2Fadmin', '', '')).toBe('/review/..%2F..%2Fadmin');
    expect(legacyTarget('/templates/%3Cscript%3E', '', '')).toBe('/rules/templates/%3Cscript%3E');
  });

  it('leaves current routes and unknown paths alone', () => {
    for (const pathname of ['/', '/review', '/review/1', '/catalog', '/rules', '/nope', '/catalog/a/b']) {
      expect(legacyTarget(pathname, '', ''), pathname).toBeNull();
    }
  });

  it('lists every old route of 0.4.x', () => {
    expect(LEGACY_REDIRECTS.map((redirect) => redirect.from).sort()).toEqual(
      ['/attributes', '/catalog/:ean', '/instructions', '/settings', '/templates', '/templates/:id'].sort()
    );
  });
});

describe('paletteGtin (Postel: accept a GTIN typed the way people type it)', () => {
  it.each([
    ['7891234567895', '7891234567895'],
    ['7891 2345-67895', '7891234567895'],
    [' 00012345678905 ', '00012345678905'],
    ['12345670', '12345670'],
    ['7891.2345.67895', '7891234567895'],
  ])('%j → %s', (query, gtin) => {
    expect(paletteGtin(query)).toBe(gtin);
  });

  it.each(['', 'jbl', '1234567', '123456789012345', '7891234abc', '-', '12 34'])('%j is not a GTIN', (query) => {
    expect(paletteGtin(query)).toBeNull();
  });
});

describe('formatNavCount', () => {
  it('prints the count with the locale and caps it', () => {
    expect(formatNavCount(48, 'en')).toBe('48');
    expect(formatNavCount(1200, 'pt-BR')).toBe('999+');
    expect(formatNavCount(0, 'en')).toBeNull();
    expect(formatNavCount(null, 'en')).toBeNull();
    expect(formatNavCount(Number.NaN, 'en')).toBeNull();
    expect(formatNavCount(-3, 'en')).toBeNull();
  });
});
