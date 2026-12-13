import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NAMESPACES, resources } from './resources';
import type { MessageTree } from './translator';

/*
 * The consistency pass of pt-BR and es that stands in for a native reader (docs/ui.md "Copy"): terminology, tone,
 * no mixed languages, no untranslated strings, complete plural sets. The table of terms lives in docs/ui.md; this file
 * keeps it from drifting. What a machine cannot judge (naturalness, regional variety) is the native reader's checklist
 * in the pull request that introduced this file.
 */

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const TRANSLATED = ['pt-BR', 'es'] as const;

function flatten(tree: MessageTree, prefix = ''): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') entries.set(name, value);
    else for (const [child, text] of flatten(value, name)) entries.set(child, text);
  }
  return entries;
}

interface Row {
  language: string;
  namespace: string;
  key: string;
  text: string;
  /** The English text of the same key (a plural form falls back to the English `_other`). */
  source: string;
}

const rows: Row[] = TRANSLATED.flatMap((language) =>
  NAMESPACES.flatMap((namespace) => {
    const english = flatten(resources.en[namespace]);
    return [...flatten(resources[language][namespace])].map(([key, text]) => ({
      language,
      namespace,
      key,
      text,
      source: english.get(key) ?? english.get(key.replace(PLURAL_SUFFIX, '_other')) ?? '',
    }));
  })
);

const id = (row: Row) => `${row.language}:${row.namespace}:${row.key}`;
/** A message without its {{placeholders}}. */
const bare = (text: string) => text.replace(/{{\s*\w+\s*}}/g, ' ');
/** A word match that understands accented letters (\b does not). */
const word = (alternatives: string) => new RegExp(`(?<![\\p{L}])(?:${alternatives})(?![\\p{L}])`, 'iu');

describe('terminology', () => {
  it('pt-BR: the review step is "conferência/conferir" and its person the "Conferente"; "revisão" is only a version number', () => {
    const offenders = rows
      .filter((row) => row.language === 'pt-BR' && /revis/i.test(row.text) && !/revision/i.test(row.source))
      .map(id);
    expect(offenders).toEqual([]);
  });

  it('pt-BR: the workflow states and the nav destination use the same word', () => {
    const t = (namespace: string, key: string) => flatten(resources['pt-BR'][namespace]).get(key);
    expect(t('workflow', 'state.AWAITING_REVIEW')).toBe('Aguardando conferência');
    expect(t('workflow', 'state.IN_REVIEW')).toBe('Em conferência');
    expect(t('common', 'nav.review')).toBe('Conferência');
    expect(t('team', 'roles.REVIEWER')).toBe('Conferente');
  });

  it('es: the review step is "revisión/revisar" and never the Portuguese "conferência"', () => {
    const offenders = rows
      .filter((row) => row.language === 'es' && word('conferência|conferir|conferente').test(row.text))
      .map(id);
    expect(offenders).toEqual([]);
  });

  it('keeps one word for "reject": pt-BR "rejeitar", es "rechazar"', () => {
    const wrong = rows.filter(
      (row) =>
        (row.language === 'pt-BR' &&
          word('rechaz\\p{L}*|reprov\\p{L}*').test(row.text) &&
          /reject/i.test(row.source)) ||
        (row.language === 'es' && word('rejeit\\p{L}*|reprob\\p{L}*').test(row.text) && /reject/i.test(row.source))
    );
    expect(wrong.map(id)).toEqual([]);
  });
});

describe('tone', () => {
  /** An imperative that opens a sentence ("Recargue e inténtelo"); the Architecture page describes tools, so it is left out. */
  const opening = (verbs: string) => new RegExp(`(?:^|[.;:?!¿¡] ?)(?:${verbs})(?![\\p{L}])`, 'u');

  it('es speaks to the reader as "tú", never "usted"', () => {
    const imperative = opening(
      'Recargue|Seleccione|Complete|Confirme|Presione|Pulse|Intente|Inténtelo|Escriba|Pegue|Suelte|Elija|Marque|' +
        'Corrija|Abra|Revise|Revíselo|Pida|Vea|Agregue|Busque|Use|Defina|Utilice|Verifique|Guarde|Cierre|Añada|Haga|' +
        'Cambie|Vuelva|Actualice|Pruébelo|Apruebe|Sortee|Cancele|Actívela|Genere|Reduzca|Solicite|Espere'
    );
    // forms that stand mid-sentence: "usted", formal verbs ("que revise", "cuando quiera", "puede revisar") and the
    // possessive "su" of the reader (your role, account, access, verdict, name)
    const formal = word(
      'usted(es)?|inténtelo|revíselo|pruébelo|actívela|' +
        '(que|hasta que|cuando|si) (revise|empiece|quiera|vuelva|corrija|agregue|elija|use)|' +
        'que (revisó|empezó)|mientras miraba|verá|(todavía|aún|ya) puede|no puede usar este|' +
        'su (rol|cuenta|acceso|veredicto|nombre y la hora|límite diario)'
    );
    const offenders = rows
      .filter((row) => row.language === 'es' && row.namespace !== 'architecture')
      .filter((row) => imperative.test(row.text) || formal.test(row.text))
      .map(id);
    expect(offenders).toEqual([]);
  });

  it('pt-BR speaks to the reader as "você", never "tu"', () => {
    const pronoun = word('tu|teu|tua|teus|tuas|contigo');
    const imperative = opening('Atualiza|Verifica|Escolhe|Seleciona|Tenta|Clica|Abre|Adiciona|Digita|Recarrega|Pede');
    const offenders = rows
      .filter((row) => row.language === 'pt-BR' && row.namespace !== 'architecture')
      .filter((row) => pronoun.test(bare(row.text)) || imperative.test(row.text))
      .map(id);
    expect(offenders).toEqual([]);
  });
});

describe('no mixed languages', () => {
  const english = word('the|and|with|your|you|this|that|are|not|please|from|will|have|has|was|were|been');
  const portugueseInSpanish = word('não|você|vocês|são|também|ainda|obrigatório|conferência|conferir');
  const spanishInPortuguese = word('usted|ustedes|también|ahora|puede|pueden|cuando|revisión|aún|todavía');

  it('has no English function words in pt-BR or es', () => {
    expect(rows.filter((row) => english.test(bare(row.text))).map(id)).toEqual([]);
  });

  it('has no Portuguese in es and no Spanish in pt-BR', () => {
    const offenders = rows.filter(
      (row) =>
        (row.language === 'es' && portugueseInSpanish.test(bare(row.text))) ||
        (row.language === 'pt-BR' && spanishInPortuguese.test(bare(row.text)))
    );
    expect(offenders.map(id)).toEqual([]);
  });
});

describe('no untranslated strings', () => {
  /** Product, partner and SEO terms that are kept as they are in every language. */
  const KEPT = [
    /^common:app\.name$/,
    /^common:errorBoundary\.stackTrace$/,
    /gtin|ean/i,
    /^product:content\.metaDescription$/,
    /^issues:fields\.meta_description$/,
    /^architecture:(nodes\.[\w-]+\.technology|skus\.[\w]+\.(name|short|billing)|firecrawl\.capabilities\.)/,
    /^settings:overrides\.units\.values\.imperial$/,
    /^settings:overrides\.image_min_(width|height)\.help$/,
    /^rules:keys\.image_min_(width|height)\.help$/,
    /^images:source\.original$/,
    /^rules:preview\.samples\./,
  ];

  it('translates every string except the kept terms and one-word cognates (Original, Global, Error…)', () => {
    const offenders = rows.filter((row) => {
      if (row.text !== row.source) return false;
      const words = bare(row.text).match(/[\p{L}]+/gu) ?? [];
      if (words.join('').length < 4 || words.length <= 1) return false;
      return !KEPT.some((pattern) =>
        pattern.test(`${row.language}:${row.namespace}:${row.key}`.replace(/^[^:]+:/, ''))
      );
    });
    expect(offenders.map(id)).toEqual([]);
  });
});

describe('plural forms', () => {
  it('every counted message has "one" and "other" in every language, and no language has extra forms', () => {
    const problems: string[] = [];
    for (const namespace of NAMESPACES) {
      const groups = (language: string) => {
        const forms = new Map<string, Set<string>>();
        for (const key of flatten(resources[language][namespace]).keys()) {
          const match = PLURAL_SUFFIX.exec(key);
          if (!match) continue;
          const base = key.replace(PLURAL_SUFFIX, '');
          forms.set(base, (forms.get(base) ?? new Set()).add(match[1]));
        }
        return forms;
      };
      const english = groups('en');
      for (const language of ['en', ...TRANSLATED]) {
        const own = groups(language);
        for (const [base, forms] of own) {
          if (!forms.has('one') || !forms.has('other'))
            problems.push(`${language}:${namespace}:${base} needs one and other`);
          if (!english.has(base)) problems.push(`${language}:${namespace}:${base} is plural only in ${language}`);
        }
        for (const base of english.keys()) {
          if (!own.has(base)) problems.push(`${language}:${namespace}:${base} is counted in English only`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('uses the plural form the language picks (pt-BR and es read 0 and 1 differently from English)', () => {
    for (const language of TRANSLATED) {
      const rules = new Intl.PluralRules(language);
      expect({ language, zero: rules.select(0), one: rules.select(1), two: rules.select(2) }).toEqual({
        language,
        zero: language === 'pt-BR' ? 'one' : 'other',
        one: 'one',
        two: 'other',
      });
    }
  });
});

describe('dates and numbers', () => {
  const root = path.resolve(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(full);
    }
  };
  walk(root);

  it('formats dates, relative times and numbers with Intl and the active language, never a fixed locale', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /(toLocale(?:Date|Time)?String\(\s*(?:\)|'[^']*'|"[^"]*")|\bnew Intl\.\w+\(\s*['"][\w-]+['"])/g
      )) {
        offenders.push(`${path.relative(root, file)}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('prints no number with toFixed (a "." decimal in pt-BR and es) outside the known exception', () => {
    // lib/images.ts prints the sharpness check as value.toFixed(2): reported to the architect (FE-5 owns the file).
    // lib/contrast.ts only builds the English table of docs/ui.md.
    const KNOWN = new Set(['lib/images.ts', 'lib/contrast.ts']);
    const offenders = files
      .filter((file) => /\.toFixed\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file))
      .filter((file) => !KNOWN.has(file));
    expect(offenders).toEqual([]);
  });
});
