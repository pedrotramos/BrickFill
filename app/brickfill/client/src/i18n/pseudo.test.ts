import { describe, expect, it } from 'vitest';
import { PSEUDO_EXPANSION, PSEUDO_LANGUAGE, pseudoLocalize, pseudoResources } from './pseudo';
import { resources } from './resources';
import { Translator, type MessageTree } from './translator';

const letters = (text: string) => (text.replace(/{{\s*\w+\s*}}/g, '').match(/\p{L}/gu) ?? []).length;
const flatten = (tree: MessageTree, prefix = ''): [string, string][] =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string' ? [[`${prefix}${key}`, value]] : flatten(value, `${prefix}${key}.`)
  );

describe('en-XA pseudo-locale', () => {
  it('accents every letter and adds about 40 percent', () => {
    const out = pseudoLocalize('Awaiting review');
    expect(out).not.toMatch(/[A-Za-z]/);
    expect(letters(out) / letters('Awaiting review')).toBeGreaterThanOrEqual(1 + PSEUDO_EXPANSION - 0.05);
  });

  it('keeps placeholders and spaces, and lengthens inside words so nothing can wrap', () => {
    const out = pseudoLocalize('Showing {{shown}} of {{count}} products');
    expect(out).toContain('{{shown}}');
    expect(out).toContain('{{count}}');
    expect(out.split(' ')).toHaveLength(5);
  });

  it('has exactly the English keys, plural suffixes included, and every text is longer', () => {
    const pseudo = pseudoResources(resources.en);
    for (const namespace of Object.keys(resources.en)) {
      const english = flatten(resources.en[namespace]);
      const derived = new Map(flatten(pseudo[namespace]));
      expect(derived.size).toBe(english.length);
      for (const [key, text] of english) {
        const out = derived.get(key) ?? '';
        expect(letters(out) >= letters(text)).toBe(true);
        expect([...text.matchAll(/{{\s*\w+\s*}}/g)].map((m) => m[0])).toEqual(
          [...out.matchAll(/{{\s*\w+\s*}}/g)].map((m) => m[0])
        );
      }
    }
  });

  it('translates through the Translator like any language, with plurals and interpolation', () => {
    const translator = new Translator({
      lng: PSEUDO_LANGUAGE,
      resources: { en: resources.en, [PSEUDO_LANGUAGE]: pseudoResources(resources.en) },
      defaultNS: 'common',
      fallbackLng: 'en',
      supportedLngs: ['en', PSEUDO_LANGUAGE],
    });
    expect(translator.resolvedLanguage).toBe(PSEUDO_LANGUAGE);
    expect(translator.t('workflow:state.AWAITING_REVIEW')).not.toMatch(/[A-Za-z]/);
    const one = translator.t('common:nav.reviewCount', { count: 1 });
    const many = translator.t('common:nav.reviewCount', { count: 7 });
    expect(one).toContain('1');
    expect(many).toContain('7');
    expect(one).not.toBe(many);
  });
});
