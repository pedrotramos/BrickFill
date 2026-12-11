import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadLakebaseQueries } from './lakebase-queries';
import {
  WORKFLOW_STATES,
  loadWorkflow,
  parseWorkflowEvents,
  probeWorkflowTables,
  renderWorkflow,
  type WorkflowTables,
} from './workflow';

const directory = join(__dirname, '..', 'config', 'lakebase-queries');
const schemas = { serving: '"brickfill_serving"', results: '"enrichment"', app: '"brickfill_app"' };
const both: WorkflowTables = { workItem: true, publication: true };
const neither: WorkflowTables = { workItem: false, publication: false };

describe('the workflow fragment as the app loads it', () => {
  const workflow = loadWorkflow(directory);

  it('lists the eight states, mutually exclusive, in the order of the design', () => {
    expect(WORKFLOW_STATES).toEqual([
      'NOT_ENRICHED',
      'ENRICHING',
      'AWAITING_REVIEW',
      'IN_REVIEW',
      'APPROVED',
      'PUBLISHED',
      'REOPENED',
      'REJECTED',
    ]);
    for (const state of WORKFLOW_STATES) expect(workflow.text, state).toContain(`'${state}'`);
  });

  it('exposes the event sets the generated fragment carries, not a second list', () => {
    const fromText = parseWorkflowEvents(readFileSync(join(directory, '_workflow.sql'), 'utf8'));
    expect(workflow.events).toEqual(fromText);
    expect(new Set(workflow.events.action)).toEqual(
      new Set([...workflow.events.reopen, 'ATTRIBUTE_CHECKED', 'REVIEW_STATUS_IN_REVIEW'])
    );
    expect(workflow.events.neutral.filter((event) => workflow.events.action.includes(event))).toEqual([]);
  });

  it('rejects a fragment with no event sets instead of treating every event as neutral', () => {
    expect(() => parseWorkflowEvents('SELECT 1')).toThrow(/event set/i);
  });

  it('uses the real tables when they exist and an empty stand-in when they do not', () => {
    const real = renderWorkflow(workflow, both);
    expect(real).toContain('{{app}}.work_item');
    expect(real).toContain('{{results}}.publication');
    const standIn = renderWorkflow(workflow, neither);
    expect(standIn).not.toContain('.work_item');
    expect(standIn).not.toContain('.publication');
    expect(standIn).toContain('WHERE FALSE');
    expect(standIn).not.toMatch(/\{\{(work_item|publication|workflow)\}\}/);
  });
});

describe('probeWorkflowTables', () => {
  it('asks Postgres which of the later tables exist', async () => {
    const asked: unknown[] = [];
    const db = {
      query(_text: string, values: unknown[] = []) {
        asked.push(values[0]);
        return Promise.resolve({ rows: [{ exists: values[0] === '"brickfill_app".work_item' }] });
      },
    };
    await expect(probeWorkflowTables(db, schemas)).resolves.toEqual({ workItem: true, publication: false });
    expect(asked).toEqual(['"brickfill_app".work_item', '"enrichment".publication']);
  });
});

describe('the four consumers read the one fragment', () => {
  const queries = loadLakebaseQueries(directory, schemas, both);
  const consumers = ['product_list', 'next_in_queue', 'catalog_overview', 'product_detail'];
  const decisionRule = "r.run_id = s.run_id OR (r.run_id IS NULL AND r.updated_at >= s.created_at AT TIME ZONE 'UTC')";

  it.each(consumers)('%s derives the state from the fragment and keeps no copy of the decision rule', (key) => {
    const text = queries.get(key)!.text;
    expect(text).toContain('workflow_state');
    expect(text).not.toMatch(/\{\{|\}\}/);
    expect(text.split(decisionRule).length - 1, 'the rule is written once, in the fragment').toBe(1);
  });

  it('compiles with the stand-ins before the later tables exist', () => {
    const early = loadLakebaseQueries(directory, schemas, neither);
    for (const key of consumers) {
      expect(early.get(key)!.text, key).not.toContain('brickfill_app".work_item');
      expect(early.get(key)!.text, key).not.toContain('enrichment".publication');
    }
  });

  it('still reads the synced catalog before the first enrichment run', () => {
    for (const key of consumers) {
      const fallback = queries.get(key)!.beforeFirstRun;
      expect(fallback?.text, key).not.toContain('"enrichment".');
      expect(fallback?.text, key).toContain('"brickfill_serving".products');
    }
  });

  it('keeps the parameters the old screens send', () => {
    expect(queries.get('product_list')!.parameters).toEqual([
      'search',
      'status',
      'review',
      'category',
      'issue',
      'refresh_token',
      'sort',
      'page_size',
      'page_offset',
    ]);
  });
});

/** Splits at commas outside quotes and parentheses. */
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let current = '';
  for (const char of text) {
    if (char === "'") quote = !quote;
    if (!quote && char === '(') depth += 1;
    if (!quote && char === ')') {
      if (depth === 0) break;
      depth -= 1;
    }
    if (!quote && depth === 0 && char === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(ts|sql)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** The event type of every INSERT INTO audit_event under server/: a literal, or `null` for an expression. */
function writtenEventTypes(): { file: string; type: string | null }[] {
  const found: { file: string; type: string | null }[] = [];
  for (const file of sourceFiles(__dirname)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/audit_event\s*\(([^)]*)\)\s*(?:VALUES\s*\(|SELECT\s)([^;`]*)/g)) {
      const columns = match[1]!.split(',').map((column) => column.trim());
      const index = columns.indexOf('event_type');
      if (index === -1) continue;
      const expression = topLevel(match[2]!)[index] ?? '';
      const literal = /^'([A-Z][A-Z0-9_]*)'$/.exec(expression);
      found.push({ file: file.slice(__dirname.length + 1), type: literal ? literal[1]! : null });
    }
  }
  return found;
}

describe('every event type the app writes is classified for the workflow', () => {
  const { events } = loadWorkflow(directory);
  const classified = new Set([...events.action, ...events.neutral]);

  it('finds the writes of the audit trail (so the scan itself is not empty)', () => {
    const types = new Set(writtenEventTypes().map((item) => item.type));
    for (const known of [
      'REVIEW_UPDATED',
      'REVIEW_REOPENED',
      'ATTRIBUTE_OVERRIDDEN',
      'ATTRIBUTE_OVERRIDE_REMOVED',
      'EVIDENCE_ADDED',
      'EVIDENCE_REMOVED',
      'ENRICHMENT_REQUESTED',
      'ATTRIBUTE_OVERRIDE_SUPERSEDED',
    ]) {
      expect(types.has(known), known).toBe(true);
    }
  });

  it('classifies each as ACTION (reopening or not) or NEUTRAL', () => {
    const unclassified = writtenEventTypes().filter((item) => item.type !== null && !classified.has(item.type));
    expect(unclassified, 'add the event to ACTION/REOPEN or NEUTRAL in src/brickfill/sql/workflow.sql').toEqual([]);
  });

  it('refuses an event type computed at run time, which no classification can cover', () => {
    expect(writtenEventTypes().filter((item) => item.type === null)).toEqual([]);
  });

  it('reopens an approval for exactly the events that change the publishable content', () => {
    for (const event of ['ATTRIBUTE_OVERRIDDEN', 'ATTRIBUTE_OVERRIDE_REMOVED', 'EVIDENCE_ADDED', 'EVIDENCE_REMOVED']) {
      expect(events.reopen, event).toContain(event);
    }
    for (const event of ['REVIEW_UPDATED', 'ENRICHMENT_REQUESTED', 'REVIEW_REOPENED', 'ATTRIBUTE_CHECKED']) {
      expect(events.reopen, event).not.toContain(event);
    }
  });
});
