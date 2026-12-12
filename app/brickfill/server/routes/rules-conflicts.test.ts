import { describe, expect, it } from 'vitest';
import { setupCategoryTemplateRoutes } from './category-templates-routes';
import { setupSettingsRoutes } from './settings-routes';
import { EDITOR, mount, treeRow, type DbState } from '../rules/test-harness';

const tree = [
  treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['100', 'Secadoras']),
  treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['101', 'Lavadoras']),
];
const dryer = {
  id: 'dryer',
  name: 'Dryers',
  revision: 3,
  active: true,
  match: { subcategory_ids: ['100'] },
  overrides: { title_order: ['brand'] },
};
const scopeRow = (overrides: object) => ({
  scope: 'subcategory',
  scope_id: '100',
  scope_name: 'Secadoras',
  content_language: null,
  content_profile: null,
  overrides,
  active: true,
  version: 4,
});
const withEditor = (state: DbState): DbState => ({ ...state, tree, editors: ['edu.editor@example.com'] });

const putScope = async (state: DbState, overrides: object, scopeId = '100', expectedVersion = 0) => {
  const { call, db } = await mount(withEditor(state), [setupSettingsRoutes, setupCategoryTemplateRoutes]);
  const reply = await call('PUT', '/api/settings/:scope/:scopeId', {
    headers: EDITOR,
    params: { scope: 'subcategory', scopeId },
    body: { overrides, expectedVersion },
  });
  return { reply, db };
};
const putTemplate = async (
  state: DbState,
  overrides: object,
  expectedRevision = 3,
  match = { subcategory_ids: ['100'] }
) => {
  const { call, db } = await mount(withEditor(state), [setupSettingsRoutes, setupCategoryTemplateRoutes]);
  const reply = await call('PUT', '/api/category-templates/:id', {
    headers: EDITOR,
    params: { id: 'dryer' },
    body: { name: 'Dryers', match, overrides, active: true, expectedRevision },
  });
  return { reply, db };
};
const inserted = (db: Awaited<ReturnType<typeof putScope>>['db']) =>
  db.writes.filter((write) => /INSERT INTO .*(category_settings|category_template)/.test(write.text));

describe('RULE_CONFLICT: a scope override against the matching template', () => {
  it('refuses with 409 RULE_CONFLICT {keys, templateId, templateRevision} and writes nothing', async () => {
    const { reply, db } = await putScope({ templates: [dryer] }, { title_order: ['model'], units: 'imperial' });
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'RULE_CONFLICT',
      keys: ['title_order'],
      templateId: 'dryer',
      templateRevision: 3,
    });
    expect(typeof reply.body!.error).toBe('string');
    expect(inserted(db)).toEqual([]);
  });

  it('saves the same scope when the keys are disjoint, or for a category the template does not match', async () => {
    expect((await putScope({ templates: [dryer] }, { units: 'imperial' })).reply.status).toBe(200);
    expect((await putScope({ templates: [dryer] }, { title_order: ['model'] }, '101')).reply.status).toBe(200);
  });

  it('still reports a stale version as SETTINGS_VERSION_CONFLICT first', async () => {
    const { reply } = await putScope(
      { templates: [dryer], scopes: [scopeRow({ faq_enabled: false })] },
      { title_order: ['m'] },
      '100',
      0
    );
    expect(reply.body).toMatchObject({ code: 'SETTINGS_VERSION_CONFLICT' });
  });
});

describe('RULE_CONFLICT: a template against the existing scope overrides', () => {
  it('refuses with 409 RULE_CONFLICT when a scope override of a category it matches sets the same key', async () => {
    const { reply, db } = await putTemplate(
      { templates: [{ ...dryer, overrides: {} }], scopes: [scopeRow({ title_order: ['x'] })] },
      { title_order: ['brand'] }
    );
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'RULE_CONFLICT',
      keys: ['title_order'],
      templateId: 'dryer',
      templateRevision: 3,
    });
    expect(inserted(db)).toEqual([]);
  });

  it('saves a template with other keys, and one that no longer matches the overridden category', async () => {
    const state = { templates: [{ ...dryer, overrides: {} }], scopes: [scopeRow({ title_order: ['x'] })] };
    expect((await putTemplate(state, { required_fact_labels: ['Voltagem'] })).reply.status).toBe(200);
    expect((await putTemplate(state, { title_order: ['brand'] }, 3, { subcategory_ids: ['101'] })).reply.status).toBe(
      200
    );
  });

  it('does not refuse the creation of a template that conflicts with nothing (expectedRevision 0)', async () => {
    expect(
      (await putTemplate({ scopes: [scopeRow({ units: 'imperial' })] }, { title_order: ['brand'] }, 0)).reply.status
    ).toBe(200);
  });
});
