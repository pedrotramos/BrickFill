import { matchTemplate, type Place, type RuleTemplate, type ScopeLevel } from './explain';

/**
 * Conflict validation (design 4.3): a flat override key may be set by the category template of a product OR by a
 * department/category/subcategory override of it, never by both. Saving either side that would create the overlap is
 * refused with `409 RULE_CONFLICT { keys, templateId, templateRevision }`.
 *
 * "Matching" is what the job does: a product gets the one most specific active template (ids, names, synonyms), and a
 * scope override applies to every product whose department/category/subcategory id it carries. The catalog tree
 * (category_tree.sql) says which combinations exist; without it (the catalog is not synced yet) only the scope itself
 * is checked.
 */

export interface CatalogRow {
  department_id?: string | null;
  department?: string | null;
  category_id?: string | null;
  category?: string | null;
  subcategory_id?: string | null;
  subcategory?: string | null;
}

export interface ConflictTemplate extends RuleTemplate {
  active: boolean;
}

export interface ConflictScope {
  scope: ScopeLevel;
  scopeId: string;
  scopeName?: string | null;
  overrides: Record<string, unknown>;
}

export interface RuleConflict {
  keys: string[];
  templateId: string;
  templateRevision: number;
  /** Template saves: the scope overrides it collides with. */
  scopes?: { scope: ScopeLevel; scopeId: string }[];
}

const keysOf = (overrides: unknown): string[] =>
  overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? Object.keys(overrides) : [];
const shared = (left: unknown, right: unknown): string[] => {
  const other = new Set(keysOf(right));
  return keysOf(left).filter((key) => other.has(key));
};
const activeOnly = (templates: readonly ConflictTemplate[]) => templates.filter((template) => template.active);

/** Places of the catalog under one scope; the scope alone when the tree knows nothing of it. */
function placesUnder(
  scope: ScopeLevel,
  scopeId: string,
  scopeName: string | null | undefined,
  tree: readonly CatalogRow[]
) {
  const found: Place[] = tree.filter((row) => row[`${scope}_id`] === scopeId);
  return found.length ? found : [{ [`${scope}_id`]: scopeId, [scope]: scopeName ?? '' } as Place];
}

/** A scope override about to be saved, against the active template each product under it would get. */
export function scopeConflict(args: {
  scope: ScopeLevel;
  scopeId: string;
  scopeName?: string | null;
  overrides: Record<string, unknown>;
  templates: readonly ConflictTemplate[];
  tree: readonly CatalogRow[];
}): RuleConflict | null {
  const templates = activeOnly(args.templates);
  const byTemplate = new Map<string, { template: ConflictTemplate; keys: Set<string> }>();
  for (const place of placesUnder(args.scope, args.scopeId, args.scopeName, args.tree)) {
    const winner = matchTemplate(templates, place)?.template as ConflictTemplate | undefined;
    if (!winner) continue;
    const keys = shared(args.overrides, winner.overrides);
    if (!keys.length) continue;
    const entry = byTemplate.get(winner.id) ?? { template: winner, keys: new Set<string>() };
    for (const key of keys) entry.keys.add(key);
    byTemplate.set(winner.id, entry);
  }
  const first = [...byTemplate.values()].sort((a, b) => (a.template.id < b.template.id ? -1 : 1))[0];
  return first
    ? { keys: [...first.keys].sort(), templateId: first.template.id, templateRevision: first.template.revision }
    : null;
}

/** A template about to be saved (`template.revision` is the one the caller holds), against the saved scope overrides. */
export function templateConflict(args: {
  template: ConflictTemplate;
  otherTemplates: readonly ConflictTemplate[];
  scopes: readonly ConflictScope[];
  tree: readonly CatalogRow[];
}): RuleConflict | null {
  const { template } = args;
  if (!template.active) return null;
  const candidates = [...activeOnly(args.otherTemplates).filter((other) => other.id !== template.id), template];
  const places: Place[] = [...args.tree];
  for (const scope of args.scopes) {
    if (!args.tree.some((row) => row[`${scope.scope}_id`] === scope.scopeId)) {
      places.push(...placesUnder(scope.scope, scope.scopeId, scope.scopeName, []));
    }
  }
  const keys = new Set<string>();
  const hit = new Map<string, { scope: ScopeLevel; scopeId: string }>();
  for (const place of places) {
    if (matchTemplate(candidates, place)?.template.id !== template.id) continue;
    for (const scope of args.scopes) {
      if (!scope.scopeId || place[`${scope.scope}_id`] !== scope.scopeId) continue;
      const overlap = shared(template.overrides, scope.overrides);
      for (const key of overlap) keys.add(key);
      if (overlap.length) hit.set(`${scope.scope}:${scope.scopeId}`, { scope: scope.scope, scopeId: scope.scopeId });
    }
  }
  if (!keys.size) return null;
  return {
    keys: [...keys].sort(),
    templateId: template.id,
    templateRevision: template.revision,
    scopes: [...hit.values()].sort((a, b) => `${a.scope}:${a.scopeId}`.localeCompare(`${b.scope}:${b.scopeId}`)),
  };
}
