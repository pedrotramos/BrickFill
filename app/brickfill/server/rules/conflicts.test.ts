import { describe, expect, it } from 'vitest';
import { scopeConflict, templateConflict } from './conflicts';
import { treeRow } from './test-harness';

const tree = [
  treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['100', 'Secadoras']),
  treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['101', 'Lavadoras']),
  treeRow(['D2', 'Audio'], ['C2', 'Fones'], ['200', 'Headphones']),
];
const tpl = (id: string, match: Record<string, string[]>, overrides: Record<string, unknown>, revision = 3) => ({
  id,
  name: id,
  revision,
  active: true,
  match: { department_ids: [], category_ids: [], subcategory_ids: [], synonyms: [], ...match },
  overrides,
});

describe('scopeConflict (a scope override saved against the matching template)', () => {
  const templates = [tpl('dryer', { subcategory_ids: ['100'] }, { title_order: ['brand'], title_max_length: 100 })];

  it('refuses a key the template of that category also sets', () => {
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '100',
        scopeName: null,
        overrides: { title_order: ['model'], units: 'imperial' },
        templates,
        tree,
      })
    ).toEqual({ keys: ['title_order'], templateId: 'dryer', templateRevision: 3 });
  });

  it('refuses a category scope when a template of one of its subcategories sets the key', () => {
    expect(
      scopeConflict({
        scope: 'category',
        scopeId: 'C1',
        scopeName: null,
        overrides: { title_max_length: 90 },
        templates,
        tree,
      })
    ).toMatchObject({ keys: ['title_max_length'], templateId: 'dryer' });
  });

  it('allows other keys, other categories, inactive templates and templates that match by name', () => {
    const args = { scopeName: null, templates, tree };
    expect(
      scopeConflict({ ...args, scope: 'subcategory', scopeId: '100', overrides: { units: 'imperial' } })
    ).toBeNull();
    expect(
      scopeConflict({ ...args, scope: 'subcategory', scopeId: '101', overrides: { title_order: ['x'] } })
    ).toBeNull();
    expect(
      scopeConflict({
        ...args,
        templates: [{ ...templates[0]!, active: false }],
        scope: 'subcategory',
        scopeId: '100',
        overrides: { title_order: ['x'] },
      })
    ).toBeNull();
    const byName = [tpl('dryer', { subcategory_names: ['secadoras'] }, { title_order: ['brand'] })];
    expect(
      scopeConflict({
        ...args,
        templates: byName,
        scope: 'subcategory',
        scopeId: '100',
        overrides: { title_order: ['x'] },
      })
    ).toMatchObject({ templateId: 'dryer' });
  });

  it('only counts the template that wins for the category (the most specific one)', () => {
    const both = [
      tpl('wide', { department_ids: ['D1'] }, { title_order: ['brand'] }),
      tpl('narrow', { subcategory_ids: ['100'] }, { units: 'metric' }),
    ];
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '100',
        scopeName: null,
        overrides: { title_order: ['x'] },
        templates: both,
        tree,
      })
    ).toBeNull();
  });

  it('works without a catalog tree, from the scope id and name alone', () => {
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '100',
        scopeName: null,
        overrides: { title_order: ['x'] },
        templates,
        tree: [],
      })
    ).toMatchObject({ keys: ['title_order'] });
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '777',
        scopeName: null,
        overrides: { title_order: ['x'] },
        templates,
        tree: [],
      })
    ).toBeNull();
  });

  it('ignores empty or unknown keys and malformed rows', () => {
    expect(
      scopeConflict({ scope: 'subcategory', scopeId: '100', scopeName: null, overrides: {}, templates, tree })
    ).toBeNull();
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '100',
        scopeName: null,
        overrides: { constructor: 1 },
        templates,
        tree,
      })
    ).toBeNull();
    expect(
      scopeConflict({
        scope: 'subcategory',
        scopeId: '100',
        scopeName: null,
        overrides: { title_order: [] },
        templates: [{ ...templates[0]!, overrides: null as never }],
        tree,
      })
    ).toBeNull();
  });
});

describe('templateConflict (a template saved against existing scope overrides)', () => {
  const scopes = [
    {
      scope: 'subcategory' as const,
      scopeId: '100',
      scopeName: null,
      overrides: { title_order: ['x'], units: 'imperial' },
    },
    { scope: 'category' as const, scopeId: 'C2', scopeName: null, overrides: { title_max_length: 90 } },
  ];

  it('refuses a key an existing scope override of a category it matches also sets', () => {
    expect(
      templateConflict({
        template: tpl('dryer', { subcategory_ids: ['100'] }, { title_order: ['brand'] }, 3),
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toEqual({
      keys: ['title_order'],
      templateId: 'dryer',
      templateRevision: 3,
      scopes: [{ scope: 'subcategory', scopeId: '100' }],
    });
  });

  it('sees scope overrides above the matched level (a department template, a subcategory override)', () => {
    expect(
      templateConflict({
        template: tpl('home', { department_ids: ['D1'] }, { title_order: ['brand'] }),
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toMatchObject({ keys: ['title_order'], templateId: 'home' });
  });

  it('allows disjoint keys, scopes outside the template, inactive templates, and categories won by another template', () => {
    expect(
      templateConflict({
        template: tpl('t', { subcategory_ids: ['100'] }, { faq_enabled: false }),
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toBeNull();
    expect(
      templateConflict({
        template: tpl('t', { subcategory_ids: ['200'] }, { title_order: ['a'] }),
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toBeNull();
    expect(
      templateConflict({
        template: { ...tpl('t', { subcategory_ids: ['100'] }, { title_order: ['a'] }), active: false },
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toBeNull();
    expect(
      templateConflict({
        template: tpl('wide', { department_ids: ['D1'] }, { title_order: ['a'] }),
        otherTemplates: [tpl('narrow', { subcategory_ids: ['100'] }, { units: 'metric' })],
        scopes,
        tree,
      })
    ).toBeNull();
  });

  it('is not affected by the previous version of the template being saved', () => {
    expect(
      templateConflict({
        template: tpl('dryer', { subcategory_ids: ['100'] }, { faq_enabled: false }),
        otherTemplates: [],
        scopes,
        tree,
      })
    ).toBeNull();
  });
});
