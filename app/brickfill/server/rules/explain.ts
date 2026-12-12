import { createHash } from 'node:crypto';
import type { ContentManifest } from '../content-manifest';

/**
 * `explain` (design 4.3): which layer gave each rule its value for one catalog node, resolved exactly as the job does
 * (`brickfill.settings.resolve`). The app cannot call Python, so this is the TypeScript twin; the golden vectors
 * (config/resolver-vectors.json, scripts/export_resolver_vectors.py) keep the two in step.
 *
 * Layers, lowest to highest precedence: BASE (the content profile) → GLOBAL (app_settings) → TEMPLATE (the most
 * specific active category template) → DEPARTMENT → CATEGORY → SUBCATEGORY (category_settings), key by key.
 */

export type Layer = 'BASE' | 'GLOBAL' | 'TEMPLATE' | 'DEPARTMENT' | 'CATEGORY' | 'SUBCATEGORY';
export type ScopeLevel = 'department' | 'category' | 'subcategory';
export const SCOPE_LEVELS: readonly ScopeLevel[] = ['department', 'category', 'subcategory'];

export interface RuleTemplate {
  id: string;
  name: string;
  revision: number;
  match: Partial<Record<string, string[]>>;
  overrides: Record<string, unknown>;
}

export interface RuleScope {
  scope: ScopeLevel;
  scopeId: string;
  scopeName?: string | null;
  contentProfile: string | null;
  overrides: Record<string, unknown>;
  version: number;
}

export interface RulesSnapshot {
  app: { contentProfile: string | null; overrides: Record<string, unknown>; version: number } | null;
  scopes: RuleScope[];
  /** Active templates only. */
  templates: RuleTemplate[];
  instructionsVersion: number | null;
}

/** Where a product sits in the catalog; empty strings for the levels below the target. */
export interface Place {
  department_id?: string | null;
  department?: string | null;
  category_id?: string | null;
  category?: string | null;
  subcategory_id?: string | null;
  subcategory?: string | null;
}

export interface ExplainResponse {
  target: { scope: ScopeLevel; id: string; name: string };
  revision: string;
  effective: {
    key: string;
    group: 'settings' | 'template';
    value: unknown;
    origin: { layer: Layer; recordId: string; label: string; revision: number | null };
    shadowed: { layer: Layer; recordId: string; value: unknown }[];
  }[];
  template: { id: string; revision: number; matchedBy: 'id' | 'name' | 'synonym' } | null;
  instructions: { version: number | null };
  /** One machine-readable line the client localizes: JSON `{ code, params }`. */
  sentence: string;
}

/** Casefolded ASCII words, as `brickfill.text.search_key` ("Peso Líquido" → "peso liquido"). */
export function searchKey(value: string): string {
  const ascii = value.normalize('NFKD').replace(/\P{ASCII}/gu, '');
  return ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const LEVELS = [
  { rank: 1, ids: 'department_ids', names: 'department_names', id: 'department_id', name: 'department' },
  { rank: 2, ids: 'category_ids', names: 'category_names', id: 'category_id', name: 'category' },
  { rank: 3, ids: 'subcategory_ids', names: 'subcategory_names', id: 'subcategory_id', name: 'subcategory' },
] as const;

interface Match {
  rank: number;
  matchedBy: 'id' | 'name' | 'synonym';
}

/** `CategoryMatch.level`: how specifically a template matches a place (3 subcategory, 2 category, 1 department). */
function matchLevel(template: RuleTemplate, place: Place): Match | null {
  const synonyms = new Set((template.match.synonyms ?? []).map(searchKey).filter(Boolean));
  let best: Match | null = null;
  for (const level of LEVELS) {
    const valueId = place[level.id] ?? '';
    const key = searchKey(place[level.name] ?? '');
    const names = new Set((template.match[level.names] ?? []).map(searchKey));
    let matchedBy: Match['matchedBy'] | null = null;
    if (valueId && (template.match[level.ids] ?? []).includes(valueId)) matchedBy = 'id';
    else if (key && names.has(key)) matchedBy = 'name';
    else if (key && synonyms.has(key)) matchedBy = 'synonym';
    if (matchedBy) best = { rank: level.rank, matchedBy };
  }
  return best;
}

/** The most specific template for a place (subcategory > category > department); ties by the smallest id. */
export function matchTemplate(
  templates: readonly RuleTemplate[],
  place: Place
): { template: RuleTemplate; matchedBy: Match['matchedBy'] } | null {
  let best: { template: RuleTemplate; match: Match } | null = null;
  for (const template of templates) {
    const match = matchLevel(template, place);
    if (!match) continue;
    if (!best || match.rank > best.match.rank || (match.rank === best.match.rank && template.id < best.template.id)) {
      best = { template, match };
    }
  }
  return best ? { template: best.template, matchedBy: best.match.matchedBy } : null;
}

const LAYER_OF_SCOPE: Record<ScopeLevel, Layer> = {
  department: 'DEPARTMENT',
  category: 'CATEGORY',
  subcategory: 'SUBCATEGORY',
};

interface Contribution {
  layer: Layer;
  recordId: string;
  label: string;
  revision: number | null;
  overrides: Record<string, unknown>;
}

export interface ExplainInput {
  manifest: ContentManifest;
  /** The deployment's profile: the fallback while app_settings has no row. */
  deploymentProfile: string;
  snapshot: RulesSnapshot;
  place: Place;
  target: ExplainResponse['target'];
}

export function explainRules(input: ExplainInput): ExplainResponse {
  const { manifest, snapshot, place, target } = input;
  const targetRank = SCOPE_LEVELS.indexOf(target.scope) + 1;
  const applicable = SCOPE_LEVELS.filter((_level, index) => index < targetRank).flatMap((level) => {
    const id = place[`${level}_id`] ?? '';
    const row = id ? snapshot.scopes.find((item) => item.scope === level && item.scopeId === id) : undefined;
    return row ? [row] : [];
  });
  const matched = matchTemplate(snapshot.templates, place);

  let profile = snapshot.app ? (snapshot.app.contentProfile ?? 'default') : input.deploymentProfile;
  for (const row of applicable) if (row.contentProfile) profile = row.contentProfile;
  const profileName = manifest.profiles.find((item) => item.id === profile)?.name ?? profile;
  const defaults = manifest.profile_defaults[profile] ?? {};

  const contributions: Contribution[] = [
    { layer: 'BASE', recordId: profile, label: profileName, revision: null, overrides: defaults },
  ];
  if (snapshot.app) {
    contributions.push({
      layer: 'GLOBAL',
      recordId: 'app_settings',
      label: 'Global settings',
      revision: snapshot.app.version,
      overrides: snapshot.app.overrides,
    });
  }
  if (matched) {
    contributions.push({
      layer: 'TEMPLATE',
      recordId: matched.template.id,
      label: matched.template.name,
      revision: matched.template.revision,
      overrides: matched.template.overrides,
    });
  }
  for (const row of applicable) {
    contributions.push({
      layer: LAYER_OF_SCOPE[row.scope],
      recordId: row.scopeId,
      label: row.scopeName || place[row.scope] || row.scopeId,
      revision: row.version,
      overrides: row.overrides,
    });
  }

  const effective = Object.entries(manifest.overrides).map(([key, spec]) => {
    const holders = contributions.filter(
      (item) => item.overrides && Object.prototype.hasOwnProperty.call(item.overrides, key)
    );
    const winner = holders[holders.length - 1];
    const origin = winner ?? contributions[0]!;
    return {
      key,
      group: spec.group === 'template' ? ('template' as const) : ('settings' as const),
      value: winner ? winner.overrides[key] : null,
      origin: { layer: origin.layer, recordId: origin.recordId, label: origin.label, revision: origin.revision },
      shadowed: holders
        .slice(0, -1)
        .reverse()
        .map((item) => ({ layer: item.layer, recordId: item.recordId, value: item.overrides[key] })),
    };
  });

  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        ...contributions.map((item) => [item.layer, item.recordId, item.revision]),
        ['INSTRUCTIONS', snapshot.instructionsVersion],
      ])
    )
    .digest('hex')
    .slice(0, 16);

  const title = effective.find((item) => item.key === 'title_order');
  const sentence = title
    ? {
        code: 'TITLE_ORDER',
        params: { layer: title.origin.layer, recordId: title.origin.recordId, label: title.origin.label },
      }
    : { code: 'NO_TITLE_ORDER', params: {} };

  return {
    target,
    revision,
    effective,
    template: matched
      ? { id: matched.template.id, revision: matched.template.revision, matchedBy: matched.matchedBy }
      : null,
    instructions: { version: snapshot.instructionsVersion },
    sentence: JSON.stringify(sentence),
  };
}
