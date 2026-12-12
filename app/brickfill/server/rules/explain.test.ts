import { describe, expect, it } from 'vitest';
import { explainRules, matchTemplate, searchKey, type ExplainResponse, type RulesSnapshot } from './explain';
import { manifest } from './test-harness';

const M = manifest();
const target: ExplainResponse['target'] = { scope: 'subcategory', id: '100', name: 'Secadoras' };
const place = {
  department_id: 'D1',
  department: 'Casa',
  category_id: 'C1',
  category: 'Lavanderia',
  subcategory_id: '100',
  subcategory: 'Secadoras',
};
const empty: RulesSnapshot = { app: null, scopes: [], templates: [], instructionsVersion: null };
const template = (
  id: string,
  match: Record<string, string[]>,
  overrides: Record<string, unknown> = {},
  revision = 1,
  name = id
) => ({
  id,
  name,
  revision,
  match: { subcategory_ids: [], category_ids: [], department_ids: [], synonyms: [], ...match },
  overrides,
});
const run = (
  snapshot: Partial<RulesSnapshot>,
  overrides: { place?: object; target?: ExplainResponse['target'] } = {}
) =>
  explainRules({
    manifest: M,
    deploymentProfile: 'default',
    snapshot: { ...empty, ...snapshot },
    place: { ...place, ...overrides.place },
    target: overrides.target ?? target,
  });
const entry = (response: ReturnType<typeof run>, key: string) => response.effective.find((item) => item.key === key)!;

describe('searchKey', () => {
  it('casefolds and drops accents and punctuation like brickfill.text.search_key', () => {
    expect(searchKey('  Peso   Líquido! ')).toBe('peso liquido');
    expect(searchKey('SECADORAS DE-CABELO')).toBe('secadoras de cabelo');
  });
});

describe('explainRules: layers', () => {
  it('has one entry per override key, every one from the profile when nothing is saved', () => {
    const response = run({});
    expect(response.effective.map((item) => item.key)).toEqual(Object.keys(M.overrides));
    for (const item of response.effective) {
      expect(item.origin).toEqual({ layer: 'BASE', recordId: 'default', label: expect.any(String), revision: null });
      expect(item.shadowed).toEqual([]);
      expect(item.value).toEqual(M.profile_defaults.default![item.key]);
      expect(item.group).toBe(M.overrides[item.key]!.group ?? 'settings');
    }
    expect(response.template).toBeNull();
    expect(response.instructions).toEqual({ version: null });
    expect(response.target).toEqual(target);
  });

  it('applies GLOBAL, TEMPLATE, DEPARTMENT, CATEGORY and SUBCATEGORY in that order, listing what each one shadowed', () => {
    const response = run({
      app: { contentProfile: 'default', overrides: { title_max_length: 120 }, version: 4 },
      templates: [template('dryer', { subcategory_ids: ['100'] }, { title_max_length: 110 }, 3, 'Dryers')],
      scopes: [
        {
          scope: 'department',
          scopeId: 'D1',
          scopeName: 'Casa',
          contentProfile: null,
          overrides: { title_max_length: 100 },
          version: 1,
        },
        {
          scope: 'category',
          scopeId: 'C1',
          scopeName: null,
          contentProfile: null,
          overrides: { title_max_length: 90 },
          version: 2,
        },
        {
          scope: 'subcategory',
          scopeId: '100',
          scopeName: null,
          contentProfile: null,
          overrides: { title_max_length: 80 },
          version: 7,
        },
      ],
    });
    const item = entry(response, 'title_max_length');
    expect(item.value).toBe(80);
    expect(item.origin).toMatchObject({ layer: 'SUBCATEGORY', recordId: '100', revision: 7 });
    // highest first, ending at the profile default
    expect(item.shadowed.map((s) => [s.layer, s.recordId, s.value])).toEqual([
      ['CATEGORY', 'C1', 90],
      ['DEPARTMENT', 'D1', 100],
      ['TEMPLATE', 'dryer', 110],
      ['GLOBAL', 'app_settings', 120],
      ['BASE', 'default', 150],
    ]);
    expect(response.template).toEqual({ id: 'dryer', revision: 3, matchedBy: 'id' });
  });

  it('labels GLOBAL, TEMPLATE and scope origins with something a person can read', () => {
    const response = run({
      app: { contentProfile: 'default', overrides: { faq_enabled: false }, version: 2 },
      templates: [template('dryer', { subcategory_ids: ['100'] }, { title_order: ['brand'] }, 1, 'Dryers')],
      scopes: [
        {
          scope: 'category',
          scopeId: 'C1',
          scopeName: 'Lavanderia',
          contentProfile: null,
          overrides: { units: 'imperial' },
          version: 1,
        },
      ],
    });
    expect(entry(response, 'faq_enabled').origin).toMatchObject({
      layer: 'GLOBAL',
      recordId: 'app_settings',
      revision: 2,
    });
    expect(entry(response, 'title_order').origin).toMatchObject({
      layer: 'TEMPLATE',
      recordId: 'dryer',
      label: 'Dryers',
      revision: 1,
    });
    expect(entry(response, 'units').origin).toMatchObject({ layer: 'CATEGORY', recordId: 'C1', label: 'Lavanderia' });
  });

  it('ignores scopes that do not contain the target and the levels below a category target', () => {
    const snapshot: Partial<RulesSnapshot> = {
      scopes: [
        {
          scope: 'category',
          scopeId: 'OTHER',
          scopeName: null,
          contentProfile: null,
          overrides: { units: 'imperial' },
          version: 1,
        },
        {
          scope: 'subcategory',
          scopeId: '100',
          scopeName: null,
          contentProfile: null,
          overrides: { faq_enabled: false },
          version: 1,
        },
      ],
    };
    expect(entry(run(snapshot), 'units').origin.layer).toBe('BASE');
    const category = run(snapshot, {
      target: { scope: 'category', id: 'C1', name: 'Lavanderia' },
      place: { subcategory_id: '', subcategory: '' },
    });
    expect(entry(category, 'faq_enabled').origin.layer).toBe('BASE');
    expect(category.target.scope).toBe('category');
  });

  it('uses the deployment profile only while app_settings has no row', () => {
    expect(entry(run({}), 'title_max_length').origin).toMatchObject({ layer: 'BASE', recordId: 'default' });
    expect(() => run({ app: { contentProfile: 'default', overrides: {}, version: 1 } })).not.toThrow();
  });

  it('skips override keys the manifest does not know instead of failing', () => {
    const response = run({ app: { contentProfile: 'default', overrides: { nope: 1, units: 'imperial' }, version: 1 } });
    expect(response.effective.some((item) => item.key === 'nope')).toBe(false);
    expect(entry(response, 'units').value).toBe('imperial');
  });
});

describe('matchTemplate', () => {
  it('matches by id, then name (accent- and case-insensitive), then synonym, and says which', () => {
    expect(matchTemplate([template('a', { subcategory_ids: ['100'] })], place)).toMatchObject({ matchedBy: 'id' });
    expect(
      matchTemplate([template('a', { subcategory_names: ['SECADORAS'] })], { ...place, subcategory_id: '' })
    ).toMatchObject({ matchedBy: 'name' });
    expect(matchTemplate([template('a', { synonyms: ['secadôras'] })], place)).toMatchObject({ matchedBy: 'synonym' });
    expect(matchTemplate([template('a', { subcategory_ids: ['999'] })], place)).toBeNull();
  });

  it('prefers the most specific level, then the smallest id', () => {
    const templates = [
      template('z-dept', { department_ids: ['D1'] }),
      template('b-sub', { subcategory_ids: ['100'] }),
      template('a-sub', { subcategory_ids: ['100'] }),
    ];
    expect(matchTemplate(templates, place)?.template.id).toBe('a-sub');
    expect(matchTemplate(templates.slice(0, 1), place)?.template.id).toBe('z-dept');
  });
});

describe('explainRules: revision, sentence, instructions', () => {
  const base: Partial<RulesSnapshot> = {
    app: { contentProfile: 'default', overrides: {}, version: 1 },
    templates: [template('dryer', { subcategory_ids: ['100'] }, { title_order: ['brand'] }, 3)],
  };

  it('hashes every record that applies, and nothing else', () => {
    const first = run(base).revision;
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(run(base).revision).toBe(first);
    const bumped = run({
      ...base,
      templates: [template('dryer', { subcategory_ids: ['100'] }, { title_order: ['brand'] }, 4)],
    });
    expect(bumped.revision).not.toBe(first);
    const unrelated = run({
      ...base,
      scopes: [
        { scope: 'category', scopeId: 'OTHER', scopeName: null, contentProfile: null, overrides: {}, version: 9 },
      ],
    });
    expect(unrelated.revision).toBe(first);
    const applying = run({
      ...base,
      scopes: [{ scope: 'category', scopeId: 'C1', scopeName: null, contentProfile: null, overrides: {}, version: 1 }],
    });
    expect(applying.revision).not.toBe(first);
  });

  it('reports the instructions version', () => {
    expect(run({ ...base, instructionsVersion: 6 }).instructions).toEqual({ version: 6 });
  });

  it('gives the one-line origin of the title order as a machine-readable sentence', () => {
    const response = run(base);
    expect(JSON.parse(response.sentence)).toEqual({
      code: 'TITLE_ORDER',
      params: { layer: 'TEMPLATE', recordId: 'dryer', label: 'dryer' },
    });
    expect(JSON.parse(run({}).sentence)).toEqual({
      code: 'TITLE_ORDER',
      params: { layer: 'BASE', recordId: 'default', label: expect.any(String) },
    });
  });
});
