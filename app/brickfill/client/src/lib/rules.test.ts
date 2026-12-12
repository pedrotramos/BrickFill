import { describe, expect, it, vi } from 'vitest';
import {
  RULE_SECTIONS,
  originLink,
  parseExplain,
  parseSentence,
  planSave,
  runSave,
  ruleConflictFrom,
  rulesBySection,
  sectionFromParam,
  sectionOfKey,
  setDraftValue,
  titlePreview,
  type Explain,
} from './rules';

const origin = (layer: string, recordId: string, label: string, revision: number | null = null) => ({
  layer,
  recordId,
  label,
  revision,
});

const explain = (patch: Partial<Explain> = {}): Explain => ({
  target: { scope: 'subcategory', id: 'sub-1', name: 'Headphones' },
  revision: 'abc',
  effective: [
    {
      key: 'title_order',
      group: 'template',
      value: ['brand', 'model'],
      origin: origin('TEMPLATE', 'headphones', 'Headphones', 4),
      shadowed: [],
    },
    {
      key: 'title_max_length',
      group: 'settings',
      value: 150,
      origin: origin('BASE', 'default', 'Default (neutral)'),
      shadowed: [],
    },
    {
      key: 'units',
      group: 'settings',
      value: 'metric',
      origin: origin('GLOBAL', 'app_settings', 'Global', 2),
      shadowed: [],
    },
    {
      key: 'image_min_width',
      group: 'settings',
      value: 1000,
      origin: origin('BASE', 'default', 'Default'),
      shadowed: [],
    },
  ],
  template: { id: 'headphones', revision: 4, matchedBy: 'name' },
  instructions: { version: 3 },
  sentence: JSON.stringify({
    code: 'TITLE_ORDER',
    params: { layer: 'TEMPLATE', recordId: 'headphones', label: 'Headphones' },
  }),
  ...patch,
});

describe('sections', () => {
  it('has five sections, Images last', () => {
    expect(RULE_SECTIONS).toEqual(['source', 'title', 'attributes', 'instructions', 'images']);
  });

  it('maps the old ?section= values and the new ones, falling back to Source', () => {
    expect(sectionFromParam('settings')).toBe('source');
    expect(sectionFromParam('templates')).toBe('title');
    expect(sectionFromParam('attributes')).toBe('attributes');
    expect(sectionFromParam('instructions')).toBe('instructions');
    expect(sectionFromParam('images')).toBe('images');
    expect(sectionFromParam('title')).toBe('title');
    expect(sectionFromParam('nope')).toBe('source');
    expect(sectionFromParam(null)).toBe('source');
  });

  it('places each rule key in one section; unknown and image keys by prefix', () => {
    expect(sectionOfKey('title_order')).toBe('title');
    expect(sectionOfKey('title_max_length')).toBe('title');
    expect(sectionOfKey('fact_sheet_layout')).toBe('title');
    expect(sectionOfKey('required_fact_labels')).toBe('title');
    expect(sectionOfKey('short_description_max_length')).toBe('title');
    expect(sectionOfKey('meta_description_required_suffixes')).toBe('title');
    expect(sectionOfKey('faq_enabled')).toBe('title');
    expect(sectionOfKey('units')).toBe('source');
    expect(sectionOfKey('image_min_width')).toBe('images');
    expect(sectionOfKey('images.max_count')).toBe('images');
    expect(sectionOfKey('something_new')).toBe('source');
  });

  it('puts the title order first and keeps unknown keys in the server order after the known ones', () => {
    const base = explain();
    const extra = (key: string) => ({
      key,
      group: 'settings' as const,
      value: 1,
      origin: origin('BASE', 'default', 'D'),
      shadowed: [],
    });
    const grouped = rulesBySection({
      ...base,
      effective: [extra('title_zzz'), extra('title_aaa'), ...base.effective],
    });
    expect(grouped.title.map((rule) => rule.key)).toEqual([
      'title_order',
      'title_max_length',
      'title_zzz',
      'title_aaa',
    ]);
  });

  it('groups the server rules by section', () => {
    const grouped = rulesBySection(explain());
    expect(grouped.title.map((rule) => rule.key)).toEqual(['title_order', 'title_max_length']);
    expect(grouped.source.map((rule) => rule.key)).toEqual(['units']);
    expect(grouped.images.map((rule) => rule.key)).toEqual(['image_min_width']);
    expect(grouped.attributes).toEqual([]);
    expect(grouped.instructions).toEqual([]);
  });
});

describe('parseExplain', () => {
  it('accepts the server shape with flat keys', () => {
    const parsed = parseExplain(explain());
    expect(parsed?.effective).toHaveLength(4);
    expect(parsed?.template?.id).toBe('headphones');
  });

  it('drops malformed rules and refuses a body that is not an explain', () => {
    const broken = {
      ...explain(),
      effective: [{ key: 7 }, null, { key: 'units', group: 'settings', value: 'metric' }, ...explain().effective],
    };
    expect(parseExplain(broken)?.effective.map((rule) => rule.key)).toEqual([
      'title_order',
      'title_max_length',
      'units',
      'image_min_width',
    ]);
    expect(parseExplain(null)).toBeNull();
    expect(parseExplain({ effective: 'x' })).toBeNull();
    expect(parseExplain({ target: { scope: 'weird', id: 'x', name: 'y' }, effective: [] })).toBeNull();
  });

  it('keeps an unknown layer as written so the UI never decides precedence', () => {
    const parsed = parseExplain({
      ...explain(),
      effective: [
        { key: 'units', group: 'settings', value: 'metric', origin: origin('FUTURE_LAYER', 'x', 'Y'), shadowed: [] },
      ],
    });
    expect(parsed?.effective[0]?.origin.layer).toBe('FUTURE_LAYER');
  });
});

describe('parseSentence', () => {
  it('reads the machine-readable sentence', () => {
    expect(parseSentence(explain().sentence)).toEqual({
      code: 'TITLE_ORDER',
      params: { layer: 'TEMPLATE', recordId: 'headphones', label: 'Headphones' },
    });
    expect(parseSentence('not json')).toBeNull();
    expect(parseSentence('{"params":{}}')).toBeNull();
  });
});

describe('originLink', () => {
  it('opens the record each layer came from', () => {
    expect(originLink(origin('TEMPLATE', 'head phones', 'H', 1))).toBe('/rules/templates/head%20phones');
    expect(originLink(origin('GLOBAL', 'app_settings', 'Global', 2))).toBe('/rules?section=source');
    expect(originLink(origin('SUBCATEGORY', 'sub/1', 'Headphones', 1))).toBe('/rules/sub%2F1?section=source');
    expect(originLink(origin('CATEGORY', 'cat-1', 'Audio', 1))).toBe('/rules/cat-1?section=source');
    expect(originLink(origin('DEPARTMENT', 'dep-1', 'Electronics', 1))).toBe('/rules/dep-1?section=source');
    expect(originLink(origin('BASE', 'default', 'Default', null))).toBeNull();
  });
});

describe('draft', () => {
  const rule = explain().effective[1]!;

  it('stores a change and drops it again when it equals what the server resolved', () => {
    const changed = setDraftValue({}, rule, 120);
    expect(changed).toEqual({ title_max_length: 120 });
    expect(setDraftValue(changed, rule, 150)).toEqual({});
  });

  it('compares lists by content, not identity', () => {
    const order = explain().effective[0]!;
    expect(setDraftValue({}, order, ['brand', 'model'])).toEqual({});
    expect(setDraftValue({}, order, ['model', 'brand'])).toEqual({ title_order: ['model', 'brand'] });
  });

  it('null means "remove the override here" and is a change', () => {
    expect(setDraftValue({}, rule, null)).toEqual({ title_max_length: null });
  });

  it('does not mutate the draft it was given', () => {
    const draft = Object.freeze({ units: 'imperial' });
    expect(setDraftValue(draft, rule, 90)).toEqual({ units: 'imperial', title_max_length: 90 });
    expect(draft).toEqual({ units: 'imperial' });
  });
});

describe('planSave', () => {
  const template = {
    id: 'headphones',
    revision: 4,
    overrides: { title_order: ['brand', 'model'], faq_enabled: false },
  };

  it('writes settings keys to the category override and the keys the matched template holds to that template', () => {
    const plan = planSave({
      explain: explain(),
      draft: { title_max_length: 120, title_order: ['model'] },
      scopeRow: {
        overrides: { units: 'imperial' },
        version: 2,
        contentLanguage: 'pt-BR',
        contentProfile: null,
        scopeName: 'Headphones',
      },
      template,
    });
    expect(plan.scope).toEqual({
      scope: 'subcategory',
      scopeId: 'sub-1',
      keys: ['title_max_length'],
      body: {
        scopeName: 'Headphones',
        contentLanguage: 'pt-BR',
        contentProfile: null,
        overrides: { units: 'imperial', title_max_length: 120 },
        expectedVersion: 2,
      },
    });
    expect(plan.template).toEqual({
      id: 'headphones',
      keys: ['title_order'],
      overrides: { title_order: ['model'], faq_enabled: false },
      expectedRevision: 4,
    });
    expect(plan.blocked).toEqual([]);
  });

  it('creates the category override with version 0 when none exists', () => {
    const plan = planSave({ explain: explain(), draft: { units: 'imperial' }, scopeRow: null, template });
    expect(plan.scope?.body.expectedVersion).toBe(0);
    expect(plan.scope?.body.overrides).toEqual({ units: 'imperial' });
    expect(plan.scope?.body.scopeName).toBe('Headphones');
    expect(plan.template).toBeNull();
  });

  it('removes a key from the layer that holds it when the draft value is null', () => {
    const plan = planSave({
      explain: explain(),
      draft: { title_max_length: null, title_order: null },
      scopeRow: {
        overrides: { title_max_length: 90, units: 'imperial' },
        version: 3,
        contentLanguage: null,
        contentProfile: null,
        scopeName: null,
      },
      template,
    });
    expect(plan.scope?.body.overrides).toEqual({ units: 'imperial' });
    expect(plan.template?.overrides).toEqual({ faq_enabled: false });
  });

  it('writes a template key the template does not hold to the category override, so no template is needed', () => {
    const plan = planSave({
      explain: explain({
        template: null,
        effective: explain().effective.map((rule) =>
          rule.key === 'title_order' ? { ...rule, origin: origin('BASE', 'default', 'Default') } : rule
        ),
      }),
      draft: { title_order: ['model'] },
      scopeRow: null,
      template: null,
    });
    expect(plan.scope?.keys).toEqual(['title_order']);
    expect(plan.scope?.body.overrides).toEqual({ title_order: ['model'] });
    expect(plan.template).toBeNull();
    expect(plan.blocked).toEqual([]);
  });

  it('blocks a rule the template holds when the template record is not available to write to', () => {
    const plan = planSave({ explain: explain(), draft: { title_order: ['x'] }, scopeRow: null, template: null });
    expect(plan.blocked).toEqual(['title_order']);
    expect(plan.scope).toBeNull();
    expect(plan.template).toBeNull();
  });

  it('ignores draft keys the server did not return', () => {
    const plan = planSave({ explain: explain(), draft: { made_up: 1 }, scopeRow: null, template });
    expect(plan.scope).toBeNull();
    expect(plan.template).toBeNull();
    expect(plan.blocked).toEqual([]);
  });

  it('plans nothing for an empty draft', () => {
    const plan = planSave({ explain: explain(), draft: {}, scopeRow: null, template });
    expect(plan).toEqual({ scope: null, template: null, blocked: [] });
  });
});

describe('ruleConflictFrom', () => {
  it('reads keys, template id and revision from a 409 RULE_CONFLICT', () => {
    expect(
      ruleConflictFrom({ code: 'RULE_CONFLICT', keys: ['title_order'], templateId: 'h', templateRevision: 4 })
    ).toEqual({
      keys: ['title_order'],
      templateId: 'h',
      templateRevision: 4,
    });
  });

  it('is null for the other 409 (a stale revision) and for junk', () => {
    expect(ruleConflictFrom({ code: 'RULE_CONFLICT', conflict: { by: 'a' } })).toBeNull();
    expect(ruleConflictFrom({ code: 'RULE_CONFLICT', keys: 'x' })).toBeNull();
    expect(ruleConflictFrom(null)).toBeNull();
    expect(ruleConflictFrom({ code: 'OTHER', keys: ['a'], templateId: 'h', templateRevision: 1 })).toBeNull();
  });
});

describe('titlePreview', () => {
  const samples = { brand: 'JBL', model: 'Tune 510BT', color: '' };

  it('builds the title from the order, leaving out empty parts, and counts against the maximum', () => {
    expect(titlePreview(['brand', 'model', 'color'], samples, 70)).toEqual({
      text: 'JBL Tune 510BT',
      length: 14,
      max: 70,
      over: false,
      remaining: 56,
    });
  });

  it('flags a title over the maximum', () => {
    const preview = titlePreview(['brand', 'model'], samples, 10);
    expect(preview.over).toBe(true);
    expect(preview.remaining).toBe(-4);
  });

  it('copes with a missing order or maximum', () => {
    expect(titlePreview([], samples, null)).toEqual({ text: '', length: 0, max: null, over: false, remaining: null });
  });
});

describe('runSave', () => {
  const plan = {
    template: { id: 'h', keys: ['title_order'], overrides: { title_order: ['x'] }, expectedRevision: 4 },
    scope: {
      scope: 'subcategory' as const,
      scopeId: 'sub-1',
      keys: ['units'],
      body: { scopeName: 'H', contentLanguage: null, contentProfile: null, overrides: {}, expectedVersion: 0 },
    },
    blocked: [],
  };

  it('saves the template first, then the category override', async () => {
    const order: string[] = [];
    const result = await runSave(plan, {
      template: async () => void order.push('template'),
      scope: async () => void order.push('scope'),
    });
    expect(order).toEqual(['template', 'scope']);
    expect(result).toEqual({ saved: ['template', 'scope'], failed: null });
  });

  it('when the second request fails, says the first is saved and which record is still pending', async () => {
    const boom = new Error('offline');
    const result = await runSave(plan, {
      template: async () => undefined,
      scope: async () => {
        throw boom;
      },
    });
    expect(result.saved).toEqual(['template']);
    expect(result.failed).toEqual({ record: 'scope', keys: ['units'], error: boom });
  });

  it('when the first request fails, nothing is saved and the second is not attempted', async () => {
    const scope = vi.fn(async () => undefined);
    const result = await runSave(plan, {
      template: async () => {
        throw new Error('x');
      },
      scope,
    });
    expect(result.saved).toEqual([]);
    expect(result.failed?.record).toBe('template');
    expect(scope).not.toHaveBeenCalled();
  });

  it('skips the record a plan does not write', async () => {
    const result = await runSave(
      { ...plan, template: null },
      { template: async () => undefined, scope: async () => undefined }
    );
    expect(result).toEqual({ saved: ['scope'], failed: null });
  });
});
