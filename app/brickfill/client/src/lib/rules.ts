import { titleExample } from './editors';
import type { CategorySettingBody, Overrides, SettingsScope } from './settings';

/*
 * The Rules screen's pure logic (ui-spec §4.9). The server's `explain` says which record gave every rule its value;
 * nothing here computes precedence. This module only routes an edit to the record that holds that kind of rule
 * (a template key to the matched template, any other key to the override of the category being viewed), and keeps
 * the draft small: a key whose draft value equals what the server resolved is not a change.
 */

export const RULE_SECTIONS = ['source', 'title', 'attributes', 'instructions', 'images'] as const;
export type RuleSection = (typeof RULE_SECTIONS)[number];

/** `?section=` of the 0.4.x Configure screens (still in old links and in the shell's redirects) and of this screen. */
const SECTION_PARAMS: Record<string, RuleSection> = {
  source: 'source',
  settings: 'source',
  title: 'title',
  templates: 'title',
  attributes: 'attributes',
  instructions: 'instructions',
  images: 'images',
};

export function sectionFromParam(raw: string | null | undefined): RuleSection {
  return (raw && Object.hasOwn(SECTION_PARAMS, raw) ? SECTION_PARAMS[raw] : undefined) ?? 'source';
}

const TITLE_KEYS = /^(title_|short_description_|meta_description_|faq_|fact_sheet_|required_fact_|optional_fact_)/;
const IMAGE_KEYS = /^(image_|images[._])/;

/** The section a rule key is shown in; a key the screen does not know yet lands in Source, never nowhere. */
export function sectionOfKey(key: string): RuleSection {
  if (IMAGE_KEYS.test(key)) return 'images';
  if (TITLE_KEYS.test(key)) return 'title';
  return 'source';
}

// --- the server's explain --------------------------------------------------------------------------------------------

export interface RuleOrigin {
  /** BASE, GLOBAL, TEMPLATE, DEPARTMENT, CATEGORY or SUBCATEGORY today; kept as written when the server adds one. */
  layer: string;
  recordId: string;
  label: string;
  revision: number | null;
}

export interface ExplainRule {
  key: string;
  group: 'settings' | 'template';
  value: unknown;
  origin: RuleOrigin;
  shadowed: { layer: string; recordId: string; value: unknown }[];
}

export interface Explain {
  target: { scope: SettingsScope; id: string; name: string };
  revision: string;
  effective: ExplainRule[];
  template: { id: string; revision: number; matchedBy: string } | null;
  instructions: { version: number | null };
  sentence: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asText = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
const SCOPES: readonly string[] = ['department', 'category', 'subcategory'];

function parseRule(raw: unknown): ExplainRule | null {
  if (!isRecord(raw) || typeof raw.key !== 'string' || !raw.key) return null;
  if (raw.group !== 'settings' && raw.group !== 'template') return null;
  const origin = isRecord(raw.origin) ? raw.origin : null;
  if (!origin || typeof origin.layer !== 'string') return null;
  return {
    key: raw.key,
    group: raw.group,
    value: raw.value ?? null,
    origin: {
      layer: origin.layer,
      recordId: asText(origin.recordId),
      label: asText(origin.label, asText(origin.recordId)),
      revision: typeof origin.revision === 'number' ? origin.revision : null,
    },
    shadowed: Array.isArray(raw.shadowed)
      ? raw.shadowed.flatMap((item) =>
          isRecord(item) && typeof item.layer === 'string'
            ? [{ layer: item.layer, recordId: asText(item.recordId), value: item.value ?? null }]
            : []
        )
      : [],
  };
}

/** Tolerant read of `GET /api/rules/:categoryId`: a malformed rule is dropped, a body that is not an explain is null. */
export function parseExplain(raw: unknown): Explain | null {
  if (!isRecord(raw) || !isRecord(raw.target) || !Array.isArray(raw.effective)) return null;
  const { target } = raw;
  if (typeof target.scope !== 'string' || !SCOPES.includes(target.scope) || typeof target.id !== 'string') return null;
  const template = isRecord(raw.template) && typeof raw.template.id === 'string' ? raw.template : null;
  return {
    target: { scope: target.scope as SettingsScope, id: target.id, name: asText(target.name, target.id) },
    revision: asText(raw.revision),
    effective: raw.effective.flatMap((item) => {
      const rule = parseRule(item);
      return rule ? [rule] : [];
    }),
    template: template
      ? {
          id: template.id as string,
          revision: typeof template.revision === 'number' ? template.revision : 0,
          matchedBy: asText(template.matchedBy),
        }
      : null,
    instructions: {
      version:
        isRecord(raw.instructions) && typeof raw.instructions.version === 'number' ? raw.instructions.version : null,
    },
    sentence: asText(raw.sentence),
  };
}

/** What people reach for first comes first; any other key keeps the server's order after these. */
const KEY_ORDER = [
  'title_order',
  'title_max_length',
  'fact_sheet_layout',
  'fact_sheet_must_include',
  'required_fact_labels',
  'optional_fact_labels',
  'short_description_min_length',
  'short_description_max_length',
  'meta_description_min_length',
  'meta_description_max_length',
  'meta_description_required_suffixes',
  'faq_enabled',
  'units',
  'image_min_width',
  'image_min_height',
];
const orderOf = (key: string) => {
  const index = KEY_ORDER.indexOf(key);
  return index === -1 ? KEY_ORDER.length : index;
};

export function rulesBySection(explain: Explain): Record<RuleSection, ExplainRule[]> {
  const grouped: Record<RuleSection, ExplainRule[]> = {
    source: [],
    title: [],
    attributes: [],
    instructions: [],
    images: [],
  };
  for (const rule of explain.effective) grouped[sectionOfKey(rule.key)].push(rule);
  // Array#sort is stable: keys outside the list keep the server's relative order
  for (const list of Object.values(grouped)) list.sort((a, b) => orderOf(a.key) - orderOf(b.key));
  return grouped;
}

/** The one machine-readable line `explain` returns (`{ code, params }`), or null when it is not that. */
export function parseSentence(sentence: string): { code: string; params: Record<string, unknown> } | null {
  try {
    const body = JSON.parse(sentence) as unknown;
    if (!isRecord(body) || typeof body.code !== 'string') return null;
    return { code: body.code, params: isRecord(body.params) ? body.params : {} };
  } catch {
    return null;
  }
}

/** Where the record an origin names can be opened, or null when it is not a record people edit (the profile). */
export function originLink(origin: RuleOrigin): string | null {
  const id = encodeURIComponent(origin.recordId);
  switch (origin.layer) {
    case 'TEMPLATE':
      return `/rules/templates/${id}`;
    case 'GLOBAL':
      return '/rules?section=source';
    case 'DEPARTMENT':
    case 'CATEGORY':
    case 'SUBCATEGORY':
      return `/rules/${id}?section=source`;
    default:
      return null;
  }
}

// --- the draft and the save plan -------------------------------------------------------------------------------------

/** Edited rules only: key → new value, or null for "remove the override here and inherit again". */
export type RuleDraft = Readonly<Record<string, unknown>>;

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

export function setDraftValue(draft: RuleDraft, rule: ExplainRule, value: unknown): RuleDraft {
  const next = { ...draft };
  if (value !== null && same(value, rule.value)) delete next[rule.key];
  else next[rule.key] = value;
  return next;
}

export interface ScopeRow {
  overrides: Overrides;
  version: number;
  contentLanguage: string | null;
  contentProfile: string | null;
  scopeName: string | null;
}

export interface TemplateRecord {
  id: string;
  revision: number;
  overrides: Overrides;
}

export interface SavePlan {
  scope: { scope: SettingsScope; scopeId: string; keys: string[]; body: CategorySettingBody } | null;
  template: { id: string; keys: string[]; overrides: Overrides; expectedRevision: number } | null;
  /** Edited template rules that no template can take: none matches this category. */
  blocked: string[];
}

function applyEdits(base: Overrides, edits: [string, unknown][]): Overrides {
  const next = { ...base };
  for (const [key, value] of edits) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

/** Which records one Save writes: template rules to the matched template, every other rule to this category's override. */
export function planSave(input: {
  explain: Explain;
  draft: RuleDraft;
  scopeRow: ScopeRow | null;
  template: TemplateRecord | null;
}): SavePlan {
  const { explain, draft, scopeRow, template } = input;
  const known = new Map(explain.effective.map((rule) => [rule.key, rule]));
  const scopeEdits: [string, unknown][] = [];
  const templateEdits: [string, unknown][] = [];
  const blocked: string[] = [];
  for (const [key, value] of Object.entries(draft)) {
    const rule = known.get(key);
    if (!rule) continue;
    // a template's own value is edited in that template; any other value becomes this category's override
    const heldByTemplate =
      rule.group === 'template' &&
      explain.template !== null &&
      rule.origin.layer === 'TEMPLATE' &&
      rule.origin.recordId === explain.template.id;
    if (heldByTemplate) {
      if (template && template.id === explain.template?.id) templateEdits.push([key, value]);
      else blocked.push(key);
    } else {
      scopeEdits.push([key, value]);
    }
  }
  return {
    scope: scopeEdits.length
      ? {
          scope: explain.target.scope,
          scopeId: explain.target.id,
          keys: scopeEdits.map(([key]) => key),
          body: {
            scopeName: scopeRow?.scopeName ?? explain.target.name,
            contentLanguage: scopeRow?.contentLanguage ?? null,
            contentProfile: scopeRow?.contentProfile ?? null,
            overrides: applyEdits(scopeRow?.overrides ?? {}, scopeEdits),
            expectedVersion: scopeRow?.version ?? 0,
          },
        }
      : null,
    template:
      templateEdits.length && template
        ? {
            id: template.id,
            keys: templateEdits.map(([key]) => key),
            overrides: applyEdits(template.overrides, templateEdits),
            expectedRevision: template.revision,
          }
        : null,
    blocked,
  };
}

/** `409 RULE_CONFLICT { keys, templateId, templateRevision }`: a template and an override of one category set one rule. */
export interface RuleKeyConflict {
  keys: string[];
  templateId: string;
  templateRevision: number;
}

export function ruleConflictFrom(body: unknown): RuleKeyConflict | null {
  if (!isRecord(body) || body.code !== 'RULE_CONFLICT') return null;
  if (!Array.isArray(body.keys) || !body.keys.every((key) => typeof key === 'string')) return null;
  if (typeof body.templateId !== 'string' || typeof body.templateRevision !== 'number') return null;
  return { keys: body.keys as string[], templateId: body.templateId, templateRevision: body.templateRevision };
}

// --- live preview ----------------------------------------------------------------------------------------------------

export interface TitlePreview {
  text: string;
  length: number;
  max: number | null;
  over: boolean;
  /** Characters left; negative when over; null without a maximum. */
  remaining: number | null;
}

/** A sample title from the draft's order, counted against the draft's maximum, as the marketplace counts it. */
export function titlePreview(
  order: readonly string[],
  samples: Readonly<Record<string, string>>,
  max: number | null
): TitlePreview {
  const text = titleExample(order, samples);
  const length = [...text].length;
  const limit = typeof max === 'number' && Number.isFinite(max) ? max : null;
  return {
    text,
    length,
    max: limit,
    over: limit !== null && length > limit,
    remaining: limit === null ? null : limit - length,
  };
}

/** A rule value as people read it in a sentence (the origin's "also set in", the change list). */
export function formatRuleValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) {
    if (!value.length) return '—';
    return value
      .map((item) => (isRecord(item) && typeof item.section === 'string' ? item.section : String(item)))
      .join(' / ');
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isRecord(value)) return JSON.stringify(value);
  return String(value);
}

export interface SaveResult {
  /** Records written, in order. */
  saved: ('template' | 'scope')[];
  /** The record whose request failed (the ones after it were not attempted), with the keys it was to carry. */
  failed: { record: 'template' | 'scope'; keys: string[]; error: unknown } | null;
}

/**
 * One Save is up to two requests (the template, then the category's override), not a transaction. This runs them in
 * order, stops at the first failure and reports what is saved and what is still pending, so the screen never has to
 * guess and never drops a change.
 */
export async function runSave(
  plan: SavePlan,
  writers: {
    template: (plan: NonNullable<SavePlan['template']>) => Promise<unknown>;
    scope: (plan: NonNullable<SavePlan['scope']>) => Promise<unknown>;
  }
): Promise<SaveResult> {
  const saved: SaveResult['saved'] = [];
  if (plan.template) {
    try {
      await writers.template(plan.template);
      saved.push('template');
    } catch (error) {
      return { saved, failed: { record: 'template', keys: plan.template.keys, error } };
    }
  }
  if (plan.scope) {
    try {
      await writers.scope(plan.scope);
      saved.push('scope');
    } catch (error) {
      return { saved, failed: { record: 'scope', keys: plan.scope.keys, error } };
    }
  }
  return { saved, failed: null };
}
