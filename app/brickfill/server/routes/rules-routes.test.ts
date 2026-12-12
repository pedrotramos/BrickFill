import { describe, expect, it } from 'vitest';
import { setupRulesRoutes } from './rules-routes';
import { EDITOR, mount, READER, treeRow, type DbState } from '../rules/test-harness';

const state = (): DbState => ({
  tree: [
    treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['100', 'Secadoras']),
    treeRow(['D1', 'Casa'], ['C1', 'Lavanderia'], ['101', 'Lavadoras']),
  ],
  app: { content_language: 'en', content_profile: 'default', overrides: { faq_enabled: false }, version: 3 },
  templates: [
    {
      id: 'dryer',
      name: 'Dryers',
      revision: 2,
      active: true,
      match: { subcategory_ids: ['100'] },
      overrides: { title_order: ['brand', 'model'] },
    },
  ],
  scopes: [
    {
      scope: 'category',
      scope_id: 'C1',
      scope_name: 'Lavanderia',
      content_profile: null,
      overrides: { units: 'imperial' },
      version: 5,
      active: true,
    },
  ],
  instructions: { version: 4, body: 'Be precise.' },
});

const get = async (id: string, headers: Record<string, string> = READER, db = state()) => {
  const { call } = await mount(db, [setupRulesRoutes]);
  return call('GET', '/api/rules/:categoryId', { params: { categoryId: id }, headers });
};

describe('GET /api/rules/:categoryId', () => {
  it('explains a subcategory: effective values with origins, the template, the revision, the instructions', async () => {
    const reply = await get('100');
    expect(reply.status).toBe(200);
    const body = reply.body as never as {
      target: unknown;
      revision: string;
      effective: { key: string; value: unknown; origin: Record<string, unknown> }[];
      template: unknown;
      instructions: unknown;
      sentence: string;
    };
    expect(body.target).toEqual({ scope: 'subcategory', id: '100', name: 'Secadoras' });
    const byKey = Object.fromEntries(body.effective.map((item) => [item.key, item]));
    expect(byKey.title_order!.origin).toMatchObject({ layer: 'TEMPLATE', recordId: 'dryer', revision: 2 });
    expect(byKey.faq_enabled!.origin).toMatchObject({ layer: 'GLOBAL', revision: 3 });
    expect(byKey.units).toMatchObject({
      value: 'imperial',
      origin: { layer: 'CATEGORY', recordId: 'C1', label: 'Lavanderia' },
    });
    expect(byKey.title_max_length!.origin.layer).toBe('BASE');
    expect(body.template).toEqual({ id: 'dryer', revision: 2, matchedBy: 'id' });
    expect(body.instructions).toEqual({ version: 4 });
    expect(body.revision).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(body.sentence).code).toBe('TITLE_ORDER');
  });

  it('also accepts a category id and a department id', async () => {
    const category = (await get('C1')).body as never as { target: unknown; template: unknown };
    expect(category.target).toEqual({ scope: 'category', id: 'C1', name: 'Lavanderia' });
    expect(category.template).toBeNull(); // the template belongs to one subcategory: not to the whole category
    const department = (await get('D1')).body as never as { target: unknown };
    expect(department.target).toEqual({ scope: 'department', id: 'D1', name: 'Casa' });
  });

  it('answers 404 RULE_TARGET_NOT_FOUND for an id that is not in the catalog, and 400 for a malformed one', async () => {
    const missing = await get('does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: 'RULE_TARGET_NOT_FOUND' });
    const tooLong = await get('x'.repeat(300));
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toMatchObject({ code: 'INVALID_RULE_TARGET' });
    const blank = await get('   ');
    expect(blank.status).toBe(400);
  });

  it('works with nothing saved and with an empty catalog (404, never a 500)', async () => {
    const bare = await get('100', READER, { tree: state().tree });
    expect(bare.status).toBe(200);
    expect((await get('100', READER, {})).status).toBe(404);
  });

  it('needs an identified user with catalog.read', async () => {
    expect((await get('100', {})).status).toBe(401);
    expect((await get('100', EDITOR)).status).toBe(200);
  });
});
