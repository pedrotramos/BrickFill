import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileLakebaseQuery, type LakebaseSchemas } from '../lakebase-queries';
import type { Queryable } from '../lakebase-lock';
import { matchTemplate, type Place, type RuleTemplate } from '../rules/explain';
import { loadWorkflow, probeWorkflowTables, renderWorkflow, type WorkflowState } from '../workflow';
import type { ProductFact } from './plan';

/**
 * The SQL side of the plan: what the catalog, the workflow and the queue say about a list of products. Reads only; the
 * workflow state is never derived here, the one fragment is embedded (design 4.1).
 */

export interface Schemas {
  /** Quoted schema names, as in the rest of the server. */
  app: string;
  results: string;
  serving: string;
}

const lakebaseSchemas = (s: Schemas): LakebaseSchemas => ({ serving: s.serving, results: s.results, app: s.app });
const strip = (text: string) => text.replace(/^--.*\n/gm, '').trim();

export const queriesDirectory = () => join(process.cwd(), 'config', 'lakebase-queries');

const tableExists = async (db: Queryable, name: string) =>
  (await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [name])).rows[0]?.exists === true;

/** A statement over the workflow states of the products `restrict` keeps; `body` selects from the CTE `wf`. */
async function workflowQuery(
  db: Queryable,
  schemas: Schemas,
  directory: string,
  restrict: string,
  body: string,
  params: string[]
) {
  const tables = await probeWorkflowTables(db, { app: schemas.app, results: schemas.results });
  const workflow = renderWorkflow(loadWorkflow(directory), tables);
  const base = strip(readFileSync(join(directory, '_products_base.sql'), 'utf8'));
  const template = `${params.map((p) => `-- @param ${p}`).join('\n')}\nWITH wf AS (${workflow}) ${body}`;
  return compileLakebaseQuery(template, lakebaseSchemas(schemas), `${base}\n  AND ${restrict}`);
}

const arg = (query: { parameters: string[] }, values: Record<string, unknown>) =>
  query.parameters.map((name) => values[name]);

/** Postgres says "undefined table": the enrichment job has not created its results tables yet (a fresh install). */
const isMissingTable = (error: unknown) => (error as { code?: string }).code === '42P01';

export interface FactsResult {
  products: ProductFact[];
  /** Where each found product sits in the catalog, to pick its template. */
  places: Map<string, Place>;
}

/** The facts of `eans`, in the order given. `retry` also reads the tries so far, which a retry carries on. */
export async function loadProductFacts(
  db: Queryable,
  schemas: Schemas,
  directory: string,
  eans: string[],
  options: { retry: boolean }
): Promise<FactsResult> {
  if (eans.length === 0) return { products: [], places: new Map() };
  const raw = await db.query(
    `SELECT gtin::text AS ean, NULLIF(TRIM(title), '') AS title, COALESCE(is_active, TRUE) AS active,
            department_id::text AS department_id, department, category_id::text AS category_id, category,
            subcategory_id::text AS subcategory_id, subcategory
     FROM ${schemas.serving}.products WHERE gtin::text = ANY($1::text[])`,
    [eans]
  );
  const known = new Map(raw.rows.map((row) => [String(row.ean), row]));
  const open = new Set(
    (
      await db.query(
        `SELECT DISTINCT ean FROM ${schemas.app}.work_item WHERE ean = ANY($1::text[]) AND state IN ('QUEUED', 'CLAIMED', 'RUNNING')`,
        [eans]
      )
    ).rows.map((row) => String(row.ean))
  );

  const states = new Map<string, WorkflowState>();
  try {
    const query = await workflowQuery(
      db,
      schemas,
      directory,
      'gtin::text = ANY(:eans::text[])',
      'SELECT wf.ean, wf.workflow_state FROM wf',
      ['eans TEXT[]']
    );
    for (const row of (await db.query(query.text, arg(query, { eans }))).rows) {
      states.set(String(row.ean), row.workflow_state as WorkflowState);
    }
  } catch (error) {
    // before the job's first run nothing was enriched: every product of the catalog is NOT_ENRICHED
    if (!isMissingTable(error)) throw error;
  }

  const priorities = new Map<string, number>();
  if (await tableExists(db, `${schemas.results}.product_signal`)) {
    const signals = await db.query(
      `SELECT ean, max(impact_pct)::float8 AS impact FROM ${schemas.results}.product_signal
       WHERE ean = ANY($1::text[]) GROUP BY ean`,
      [eans]
    );
    for (const row of signals.rows) priorities.set(String(row.ean), Math.round(Number(row.impact ?? 0)));
  }

  const attempts = new Map<string, number>();
  if (options.retry) {
    const tries = await db.query(
      `SELECT ean, max(attempt)::int AS attempt FROM ${schemas.app}.work_item WHERE ean = ANY($1::text[]) GROUP BY ean`,
      [eans]
    );
    for (const row of tries.rows) attempts.set(String(row.ean), Number(row.attempt));
  }

  const places = new Map<string, Place>();
  const products = eans.map((ean): ProductFact => {
    const row = known.get(ean);
    if (row) places.set(ean, row as Place);
    return {
      ean,
      title: row ? ((row.title as string | null) ?? null) : null,
      found: Boolean(row),
      active: row ? row.active === true : false,
      open: open.has(ean),
      workflowState: row ? (states.get(ean) ?? (open.has(ean) ? 'ENRICHING' : 'NOT_ENRICHED')) : null,
      priority: priorities.get(ean) ?? 0,
      attempt: attempts.get(ean) ?? 0,
    };
  });
  return { products, places };
}

export type ScopeKind =
  | { kind: 'CATEGORY_GAP'; category: string }
  | { kind: 'TOP_IMPACT'; n: number; category?: string };

/**
 * The GTINs a scope stands for, in the order a person would take them: the products of a category never enriched
 * (by title), or the best `n` by impact (those with signals, never enriched). `null` when the catalog has no impact
 * signals, so the caller can say SIGNALS_UNAVAILABLE.
 */
export async function resolveScope(
  db: Queryable,
  schemas: Schemas,
  directory: string,
  scope: ScopeKind,
  cap: number
): Promise<string[] | null> {
  const inCategory = `(:category::text = '' OR category = :category::text OR category_id::text = :category::text)`;
  try {
    if (scope.kind === 'CATEGORY_GAP') {
      const query = await workflowQuery(
        db,
        schemas,
        directory,
        inCategory,
        `SELECT wf.ean FROM wf JOIN ${schemas.serving}.products p ON p.gtin::text = wf.ean
         WHERE wf.workflow_state = 'NOT_ENRICHED'
         ORDER BY p.title, wf.ean LIMIT :cap::int`,
        ['category STRING', 'cap INT']
      );
      const found = await db.query(query.text, arg(query, { category: scope.category, cap }));
      return found.rows.map((row) => String(row.ean));
    }
    if (!(await tableExists(db, `${schemas.results}.product_signal`))) return null;
    const query = await workflowQuery(
      db,
      schemas,
      directory,
      inCategory,
      `SELECT wf.ean FROM wf
         JOIN (SELECT ean, max(impact_pct) AS impact FROM ${schemas.results}.product_signal GROUP BY ean) s ON s.ean = wf.ean
         WHERE wf.workflow_state = 'NOT_ENRICHED'
         ORDER BY s.impact DESC NULLS LAST, wf.ean LIMIT :n::int`,
      ['category STRING', 'n INT']
    );
    const found = await db.query(query.text, arg(query, { category: scope.category ?? '', n: scope.n }));
    return found.rows.map((row) => String(row.ean));
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

export interface RulesSummary {
  instructionsVersion: number | null;
  /** The template every planned product shares; null when they use several, or none. */
  templateId: string | null;
  templateRevision: number | null;
  templates: { templateId: string; templateRevision: number; products: number }[];
}

/** The rules the run will apply to the products: the active instructions and the template of each product's category. */
export async function loadRules(db: Queryable, S: string, places: Place[]): Promise<RulesSummary> {
  const instructions = await db.query(`SELECT version FROM ${S}.agent_instruction_version WHERE active LIMIT 1`);
  const rows = await db.query(
    `SELECT id, name, revision, match, overrides FROM ${S}.category_template WHERE active ORDER BY id`
  );
  const templates: RuleTemplate[] = rows.rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    revision: Number(row.revision),
    match: (row.match ?? {}) as RuleTemplate['match'],
    overrides: (row.overrides ?? {}) as Record<string, unknown>,
  }));
  const used = new Map<string, { templateId: string; templateRevision: number; products: number }>();
  let without = 0;
  for (const place of places) {
    const matched = matchTemplate(templates, place);
    if (!matched) {
      without += 1;
      continue;
    }
    const entry = used.get(matched.template.id) ?? {
      templateId: matched.template.id,
      templateRevision: matched.template.revision,
      products: 0,
    };
    entry.products += 1;
    used.set(matched.template.id, entry);
  }
  const list = [...used.values()];
  const single = list.length === 1 && without === 0 ? list[0]! : null;
  return {
    instructionsVersion: instructions.rows[0] ? Number(instructions.rows[0].version) : null,
    templateId: single?.templateId ?? null,
    templateRevision: single?.templateRevision ?? null,
    templates: list,
  };
}

/**
 * The revisions of everything besides the templates and the instructions that decides what the job will do: the
 * workspace settings, the settings of each category and the requirement and criticality overrides. A change to any of
 * them bumps a revision or adds a row, so the stamp differs; two reads with no change in between are equal.
 */
export async function rulesStamp(db: Queryable, S: string): Promise<string> {
  const read = async (name: string, text: string) => {
    try {
      const found = await db.query(text);
      return `${name}:${String(found.rows[0]?.stamp ?? '')}`;
    } catch (error) {
      if (isMissingTable(error)) return `${name}:`;
      throw error;
    }
  };
  const parts = await Promise.all([
    read('settings', `SELECT string_agg(id || '.' || version, ',') AS stamp FROM ${S}.app_settings`),
    read(
      'category',
      `SELECT string_agg(scope || '/' || scope_id || '.' || version || '.' || active, ',' ORDER BY scope, scope_id) AS stamp
       FROM ${S}.category_settings`
    ),
    read(
      'requirements',
      `SELECT string_agg(subcategory_id || '/' || attribute_id || '.' || revision, ',' ORDER BY subcategory_id, attribute_id) AS stamp
       FROM ${S}.attribute_requirement_override`
    ),
    read(
      'criticality',
      `SELECT string_agg(subcategory_id || '/' || attribute_id || '.' || revision, ',' ORDER BY subcategory_id, attribute_id) AS stamp
       FROM ${S}.attribute_criticality_override`
    ),
  ]);
  return parts.join('|');
}
