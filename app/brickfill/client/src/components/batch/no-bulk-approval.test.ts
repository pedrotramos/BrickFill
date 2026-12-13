import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NAMESPACES, resources } from '../../i18n/resources';
import { SUPPORTED_LANGUAGES } from '../../i18n/languages';
import type { MessageTree } from '../../i18n/translator';

/**
 * No "approve all" anywhere (ui-spec §4.7): the words are not in any locale of the app, and the batch screens hold no
 * control that picks products: the only way to a bulk approval is the sample, drawn by the server.
 */
const CLIENT = join(__dirname, '..', '..');

function strings(tree: MessageTree, prefix = ''): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string' ? [[`${prefix}${key}`, value] as [string, string]] : strings(value, `${prefix}${key}.`)
  );
}

// "approve all", "accept all", "approve everything", and the same in Portuguese and Spanish
const BULK_WORDS =
  /\b(approve|accept|release|confirm)\s+(all|everything|every product)\b|\b(aprovar|aceitar|liberar|confirmar|aprobar|aceptar)\s+(tod[oa]s?|tudo|todo)\b/i;

describe('no approve-all affordance', () => {
  for (const language of SUPPORTED_LANGUAGES.map((entry) => entry.code)) {
    it(`${language}: no locale text offers to approve everything`, () => {
      const offenders = NAMESPACES.flatMap((namespace) =>
        strings(resources[language][namespace], `${namespace}:`).filter(([, text]) => BULK_WORDS.test(text))
      );
      expect(offenders).toEqual([]);
    });
  }

  it('the batch locale carries the guarded wording in every language: the count, the sample and the rule', () => {
    for (const language of SUPPORTED_LANGUAGES.map((entry) => entry.code)) {
      const keys = new Set(
        strings(resources[language].batch).map(([key]) => key.replace(/_(one|other|few|many)$/, ''))
      );
      for (const key of ['title', 'release.button', 'release.confirm.title', 'sample.draw', 'steps.eligible']) {
        expect(keys.has(key), `${language}:batch:${key}`).toBe(true);
      }
    }
  });

  it('the pt-BR review step is Conferência / Conferir, as the brief asks', () => {
    const text = JSON.stringify(resources['pt-BR'].batch);
    expect(text).toMatch(/Conferi|Conferên/);
  });
});

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('the batch screens never let a person pick the products to approve', () => {
  const files = [
    ...sources(join(CLIENT, 'components', 'batch')),
    join(CLIENT, 'pages', 'review', 'BatchPage.tsx'),
    join(CLIENT, 'lib', 'batch.ts'),
    join(CLIENT, 'lib', 'batch-api.ts'),
  ].map((path) => ({ path: relative(CLIENT, path), text: readFileSync(path, 'utf8') }));

  it('has files to look at', () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
  });

  it('has no checkbox, select-all or product list in a request body', () => {
    for (const file of files) {
      expect(file.text, file.path).not.toMatch(/\bCheckbox\b|type=["']checkbox["']|selectAll|select-all|toggleAll/);
      expect(file.text, file.path).not.toMatch(/\beans\s*:/);
    }
  });
});
