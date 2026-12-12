import { join } from 'node:path';
import type { Response } from 'express';
import type { Queryable } from '../lakebase-lock';
import { loadLakebaseQueries, readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { runLakebaseQuery } from '../routes/lakebase-query-routes';
import { objectValue, text } from '../settings-events';
import {
  scopeConflict,
  templateConflict,
  type CatalogRow,
  type ConflictScope,
  type ConflictTemplate,
  type RuleConflict,
} from './conflicts';
import { SCOPE_LEVELS, type ScopeLevel } from './explain';
import { sendRulesError } from './errors';

/** Reads of the rule records, shared by the explain route and the conflict hooks of the settings and template routes. */

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export async function activeTemplates(client: Queryable, S: string): Promise<ConflictTemplate[]> {
  const rows = (await client.query(`SELECT * FROM ${S}.category_template WHERE active ORDER BY id`)).rows;
  return rows.map((row) => {
    const match = objectValue(row.match);
    return {
      id: text(row.id) ?? '',
      name: text(row.name) ?? '',
      revision: Number(row.revision),
      active: true,
      match: Object.fromEntries(Object.entries(match).map(([key, value]) => [key, strings(value)])),
      overrides: objectValue(row.overrides),
    };
  });
}

export interface ScopeRecord extends ConflictScope {
  contentProfile: string | null;
  version: number;
}

export async function activeScopes(client: Queryable, S: string): Promise<ScopeRecord[]> {
  const rows = (await client.query(`SELECT * FROM ${S}.category_settings WHERE active`)).rows;
  return rows.flatMap((row) => {
    const scope = SCOPE_LEVELS.find((level) => level === row.scope);
    if (!scope) return [];
    return [
      {
        scope,
        scopeId: text(row.scope_id) ?? '',
        scopeName: text(row.scope_name),
        contentProfile: text(row.content_profile),
        overrides: objectValue(row.overrides),
        version: Number(row.version),
      },
    ];
  });
}

/** The catalog tree (department > category > subcategory), read once per call; empty while the catalog is not synced. */
export function catalogTreeLoader(lakebase: Parameters<typeof runLakebaseQuery>[0], appSchema: string) {
  const query = loadLakebaseQueries(join(process.cwd(), 'config', 'lakebase-queries'), {
    serving: readLakebaseSchema(),
    results: readResultsSchema(),
    app: appSchema,
  }).get('category_tree');
  return async (): Promise<CatalogRow[]> => {
    if (!query) return [];
    try {
      return (await runLakebaseQuery(lakebase, query, [])) as CatalogRow[];
    } catch (error) {
      console.warn('Catalog tree unavailable; checking rule conflicts on the saved record only', error);
      return [];
    }
  };
}

/** Thrown inside a save's transaction when it would make a template and a scope override set the same key. */
export class RuleConflictError extends Error {
  constructor(readonly conflict: RuleConflict) {
    super('RULE_CONFLICT');
  }
}

export async function assertScopeFree(
  client: Queryable,
  S: string,
  tree: readonly CatalogRow[],
  scope: { scope: ScopeLevel; scopeId: string; scopeName?: string | null; overrides: Record<string, unknown> }
) {
  const conflict = scopeConflict({ ...scope, templates: await activeTemplates(client, S), tree });
  if (conflict) throw new RuleConflictError(conflict);
}

export async function assertTemplateFree(
  client: Queryable,
  S: string,
  tree: readonly CatalogRow[],
  template: ConflictTemplate
) {
  if (!template.active) return;
  const conflict = templateConflict({
    template,
    otherTemplates: await activeTemplates(client, S),
    scopes: await activeScopes(client, S),
    tree,
  });
  if (conflict) throw new RuleConflictError(conflict);
}

export function replyRuleConflict(res: Response, error: RuleConflictError) {
  const { keys, templateId, templateRevision, scopes } = error.conflict;
  sendRulesError(res, 409, 'RULE_CONFLICT', { keys, templateId, templateRevision, ...(scopes ? { scopes } : {}) });
}
