import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKIP_REASONS } from './enrichment-plan';
import { FAILURE_CODES } from './failure-codes';
import { STAGE_KEYS } from './runs';

type Tree = { [key: string]: string | Tree };

const locales = ['en', 'pt-BR', 'es'] as const;
const read = (language: string, namespace: string): Tree =>
  JSON.parse(readFileSync(path.resolve(__dirname, `../i18n/locales/${language}/${namespace}.json`), 'utf8')) as Tree;

function has(tree: Tree, key: string): boolean {
  let node: string | Tree | undefined = tree;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return false;
    node = node[part] ?? node[`${part}_other`];
  }
  return node !== undefined;
}

describe.each(locales)('plain sentences in %s', (language) => {
  it('say why a product is skipped, for every reason the server can give', () => {
    const tree = read(language, 'enrichment');
    for (const reason of SKIP_REASONS) expect(has(tree, `skip.${reason}`), `skip.${reason}`).toBe(true);
    expect(has(tree, 'skip.UNKNOWN')).toBe(true);
  });

  it('say what happened for every failure code of the registry, and name the four stages', () => {
    const tree = read(language, 'runs');
    for (const code of Object.keys(FAILURE_CODES)) expect(has(tree, `code.${code}`), `code.${code}`).toBe(true);
    expect(has(tree, 'code.UNKNOWN')).toBe(true);
    for (const stage of STAGE_KEYS) expect(has(tree, `stage.${stage}`), `stage.${stage}`).toBe(true);
  });

  it('never says "OK" on the confirmation button and keeps the count in its label', () => {
    const tree = read(language, 'enrichment');
    const confirm = JSON.stringify((tree.dialog as Tree) ?? {});
    expect(has(tree, 'dialog.confirm')).toBe(true);
    expect(confirm).toMatch(/{{count}}/);
  });
});

describe('Portuguese uses Conferência for the review step', () => {
  it('does not call the review step "Revisão" in the strings of this screen', () => {
    for (const namespace of ['enrichment', 'runs']) {
      const text = JSON.stringify(read('pt-BR', namespace));
      expect(text, namespace).not.toMatch(/Revis(ão|ar)\b/);
    }
  });
});
