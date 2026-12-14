import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Queryable } from './lakebase-lock';

/**
 * The workflow state of a product (design 4.1). The state is derived in SQL by one fragment, written once in
 * src/brickfill/sql/workflow.sql and exported to config/lakebase-queries/_workflow.sql; the queries embed it with
 * `{{workflow}}` and the jobs read the same text. Nothing here derives a state: this module loads the fragment, fills
 * its placeholders and tells which of the tables it reads exist yet.
 */

export const WORKFLOW_STATES = [
  'NOT_ENRICHED',
  'ENRICHING',
  'AWAITING_REVIEW',
  'IN_REVIEW',
  'APPROVED',
  'PUBLISHED',
  'REOPENED',
  'REJECTED',
] as const;
export type WorkflowState = (typeof WORKFLOW_STATES)[number];

/** Audit event types by what they do to the state (design 4.1): defined in the fragment, read from its header. */
export interface WorkflowEvents {
  /** Content of the publishable version changed: also reopens an approval. */
  reopen: readonly string[];
  /** A reviewer acted: REOPEN plus the actions that do not change content. */
  action: readonly string[];
  /** Written to the trail, never changes the state. */
  neutral: readonly string[];
}

/** The later tables the fragment reads: the runs table (`work_item`) and the publish job's marker (`publication`). */
export interface WorkflowTables {
  workItem: boolean;
  publication: boolean;
}

export interface Workflow {
  /** The fragment, without its comment lines; `{{products_base}}`, `{{app}}`, `{{results}}`, `{{work_item}}` and `{{publication}}` still open. */
  text: string;
  events: WorkflowEvents;
  /** Empty stand-ins of the tables that may not exist yet. */
  standIns: { workItem: string; publication: string };
}

const EVENT_LINE = /^--\s*@events\s+([A-Z_]+)\s+(.+?)\s*$/gm;

/** Reads the `-- @events NAME a, b` header the exporter writes. Throws when a set is missing. */
export function parseWorkflowEvents(sql: string): WorkflowEvents {
  const sets = new Map<string, string[]>();
  for (const match of sql.matchAll(EVENT_LINE)) {
    sets.set(
      match[1]!,
      match[2]!
        .split(',')
        .map((event) => event.trim())
        .filter(Boolean)
    );
  }
  const set = (name: string) => {
    const events = sets.get(name);
    if (!events?.length) throw new Error(`The workflow fragment declares no ${name} event set`);
    return events;
  };
  return { reopen: set('REOPEN'), action: set('ACTION'), neutral: set('NEUTRAL') };
}

const withoutComments = (text: string) => text.replace(/^--.*\n/gm, '').trim();

/** Loads the exported fragment and the stand-ins from the query directory (config/lakebase-queries). */
export function loadWorkflow(directory: string): Workflow {
  const read = (name: string) => readFileSync(join(directory, name), 'utf8');
  const fragment = read('_workflow.sql');
  return {
    text: withoutComments(fragment),
    events: parseWorkflowEvents(fragment),
    standIns: {
      workItem: withoutComments(read('_pending_work_item.sql')),
      publication: withoutComments(read('_pending_publication.sql')),
    },
  };
}

/** The fragment with `{{work_item}}` and `{{publication}}` filled: the table when it exists, an empty stand-in if not. */
export function renderWorkflow(workflow: Workflow, tables: WorkflowTables): string {
  return workflow.text
    .replace(/\{\{work_item\}\}/g, tables.workItem ? '{{app}}.work_item' : `(${workflow.standIns.workItem})`)
    .replace(
      /\{\{publication\}\}/g,
      tables.publication ? '{{results}}.publication' : `(${workflow.standIns.publication})`
    );
}

/** Which of the later tables exist. Probe after the migrations ran: the answer changes when a newer version deploys. */
export async function probeWorkflowTables(
  db: Queryable,
  schemas: { app: string; results: string }
): Promise<WorkflowTables> {
  const exists = async (table: string) =>
    (await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table])).rows[0]?.exists === true;
  return {
    workItem: await exists(`${schemas.app}.work_item`),
    publication: await exists(`${schemas.results}.publication`),
  };
}
