import { join } from 'node:path';
import { createAuthz, installAuthz } from '../authz';
import { runChain, recordingAppkit, type RecordedRoute, type Reply } from '../authz/test-harness';
import { loadContentManifest } from '../content-manifest';

/** TEST ONLY: an in-memory stand-in for the Lakebase tables the rules code reads, and a way to call the routes. */

type Row = Record<string, unknown>;

export const EDITOR = { 'x-forwarded-email': 'edu.editor@example.com', 'x-forwarded-user': '5' };
export const READER = { 'x-forwarded-email': 'rita@example.com', 'x-forwarded-user': '2' };

export const manifest = () => loadContentManifest(join(__dirname, '..', '..', 'config', 'content-manifest.json'));

/** One row of the catalog tree (config/lakebase-queries/category_tree.sql). */
export const treeRow = (department: [string, string], category: [string, string], subcategory: [string, string]) => ({
  department_id: department[0],
  department: department[1],
  category_id: category[0],
  category: category[1],
  subcategory_id: subcategory[0],
  subcategory: subcategory[1],
  product_count: 3,
});

export interface DbState {
  app?: Row | null;
  scopes?: Row[];
  templates?: Row[];
  tree?: Row[];
  instructions?: Row | null;
  editors?: string[];
  /** Everything written, in order. */
  writes?: { text: string; params: unknown[] }[];
}

export function fakeRulesDb(state: DbState = {}) {
  const writes = (state.writes = state.writes ?? []);
  const queries: { text: string; params: unknown[] }[] = [];
  async function query(text: string, params: unknown[] = []): Promise<{ rows: Row[] }> {
    queries.push({ text, params });
    if (/has_editor/.test(text)) return { rows: [{ has_editor: true }] };
    if (/app_limit/.test(text)) return { rows: [] };
    if (/team_member/.test(text)) {
      const email = String(params[0]);
      return { rows: (state.editors ?? []).includes(email) ? [{ roles: ['RULES_EDITOR'], active: true }] : [] };
    }
    if (/product_count/.test(text)) return { rows: state.tree ?? [] };
    if (/DISTINCT department_id, category_id, subcategory_id/.test(text)) return { rows: state.tree ?? [] };
    if (/^\s*INSERT/i.test(text)) {
      writes.push({ text, params });
      if (/category_settings/.test(text)) {
        return {
          rows: [
            {
              scope: params[0],
              scope_id: params[1],
              scope_name: params[2],
              content_language: params[3],
              content_profile: params[4],
              overrides: JSON.parse(String(params[5])),
              active: true,
              version: 2,
              updated_by: 'x',
              updated_at: null,
            },
          ],
        };
      }
      if (/category_template/.test(text)) {
        return {
          rows: [
            {
              id: params[0],
              name: params[1],
              match: JSON.parse(String(params[2])),
              overrides: JSON.parse(String(params[3])),
              active: params[4],
              revision: 2,
              updated_by: 'x',
              updated_at: null,
            },
          ],
        };
      }
      return { rows: [] };
    }
    if (/FROM\s+\S*category_settings/.test(text)) {
      const rows = state.scopes ?? [];
      return {
        rows: params.length >= 2 ? rows.filter((r) => r.scope === params[0] && r.scope_id === params[1]) : rows,
      };
    }
    if (/FROM\s+\S*category_template/.test(text)) {
      const rows = state.templates ?? [];
      const active = /WHERE\s+active/.test(text) ? rows.filter((r) => r.active !== false) : rows;
      return { rows: /WHERE id = \$1/.test(text) ? active.filter((r) => r.id === params[0]) : active };
    }
    if (/FROM\s+\S*app_settings/.test(text)) return { rows: state.app ? [state.app] : [] };
    if (/FROM\s+\S*agent_instruction_version/.test(text))
      return { rows: state.instructions ? [state.instructions] : [] };
    return { rows: [] };
  }
  const client = { query, release: () => undefined };
  const db = { query, pool: { query, connect: async () => client } };
  return { db, queries, writes };
}

export type Mounted = Map<string, RecordedRoute>;

/** Mounts route setups on a recording app; `call('PUT', '/api/x/:id', {...})` runs the whole handler chain. */
export async function mount(
  state: DbState,
  setups: ((appkit: never) => Promise<void> | void)[]
): Promise<{
  call: (method: string, path: string, call?: Parameters<typeof runChain>[1]) => Promise<Reply>;
  db: ReturnType<typeof fakeRulesDb>;
}> {
  const db = fakeRulesDb(state);
  installAuthz(createAuthz({ db: db.db, schema: '"brickfill_app"', env: {} }));
  const { appkit, routes } = recordingAppkit(db.db);
  for (const setup of setups) await setup(appkit as never);
  const table = new Map(routes.map((route) => [`${route.method.toUpperCase()} ${route.path}`, route]));
  return {
    db,
    call: async (method, path, call = {}) => {
      const route = table.get(`${method} ${path}`);
      if (!route) throw new Error(`no route ${method} ${path}`);
      return runChain(route.handlers, call);
    },
  };
}
