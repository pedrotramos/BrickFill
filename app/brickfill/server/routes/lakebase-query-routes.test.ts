import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordingAppkit, runChain } from '../authz/test-harness';
import { LEGACY_QUERY_KEYS, setupLakebaseQueryRoutes } from './lakebase-query-routes';

/**
 * The old query endpoint (/api/lakebase-query/:key) keeps serving the old screens until FE-2 replaces them (BE-5, F12):
 * only the keys they use, with the paging checked before the database is asked.
 */

const clientRoot = join(__dirname, '..', '..', 'client', 'src');
const queriesDirectory = join(__dirname, '..', '..', 'config', 'lakebase-queries');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

/** What the client reads today: every call site of `useCatalogQuery` and the key it passes. Pinned exactly. */
const CLIENT_CALLS: Record<string, number> = {
  attribute_requirement_summary: 1,
  category_tree: 6,
  next_in_queue: 1,
  product_attributes: 1,
  product_detail: 1,
  product_facts: 1,
  product_issues: 1,
};
/**
 * The number of calls, pinned on its own: the per-key counts above must add up to it, and the scan must find it.
 * (FE-2 moved the Overview and the Catalog list to /api/catalog/*: catalog_overview, product_list and issue_codes
 * are no longer read through this endpoint by the client.)
 */
const CLIENT_CALL_TOTAL = 12;
/**
 * The source without its comments: block comments and every `//` comment, whole-line or trailing. Quotes and template
 * literals are copied as they are, so a `//` inside a string (a URL) stays; a backslash outside them keeps the next
 * character (an escaped `/` of a regex literal is not a comment). Not a full parser: a regex literal holding an
 * unescaped `//` would lose the rest of its line, which hides code and so fails the counts below rather than passing.
 */
function withoutComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    const next = text[i + 1];
    if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (char === "'" || char === '"' || char === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== char) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (char === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

/**
 * Every use of `useCatalogQuery` in the client source (tests aside), comments removed. A use that is not a call whose
 * first argument is a plain string literal (a variable, a template literal, a wrapper, an alias, a call split over
 * lines with a computed key) is returned as `dynamic`, so a key the allow-list cannot see fails the test.
 */
function clientUses(): { keys: string[]; dynamic: string[] } {
  const keys: string[] = [];
  const dynamic: string[] = [];
  for (const file of sourceFiles(clientRoot)) {
    const source = withoutComments(readFileSync(file, 'utf8'));
    for (const match of source.matchAll(/\buseCatalogQuery\b/g)) {
      const before = source.slice(Math.max(0, match.index - 40), match.index);
      const after = source.slice(match.index + match[0].length);
      if (/function\s+$/.test(before)) continue; // the definition
      if (/import\b[^;]*$/.test(before) || /^\s*[,}]/.test(after)) continue; // an import specifier
      const call = /^\s*(?:<[^()]*>)?\s*\(\s*(['"])([a-z_]+)\1\s*[,)]/.exec(after);
      if (call) keys.push(call[2]!);
      else dynamic.push(`${file.slice(clientRoot.length + 1)}: ${after.slice(0, 60).replace(/\s+/g, ' ')}`);
    }
  }
  return { keys: keys.sort(), dynamic };
}
const keysUsedByTheClient = () => [...new Set(clientUses().keys)];

/** Call sites of the hook (`useCatalogQuery(` or `useCatalogQuery<...>(`), whatever their arguments, definition aside. */
function countCallSites(): number {
  let count = 0;
  for (const file of sourceFiles(clientRoot)) {
    const source = withoutComments(readFileSync(file, 'utf8'));
    count += [...source.matchAll(/(?<!function\s+)\buseCatalogQuery\s*(?:<[^()]*>)?\s*\(/g)].length;
  }
  return count;
}

function mount(rows: Record<string, unknown>[] = []) {
  const calls: { text: string; params: unknown[] }[] = [];
  const lakebase = {
    async query(text: string, params: unknown[] = []) {
      if (text.includes('to_regclass')) return { rows: [{ exists: true }] };
      calls.push({ text, params });
      return { rows };
    },
  };
  const { appkit, routes } = recordingAppkit(lakebase);
  const previous = process.cwd();
  process.chdir(join(__dirname, '..', '..'));
  try {
    setupLakebaseQueryRoutes(appkit as never);
  } finally {
    process.chdir(previous);
  }
  const route = routes.find((r) => r.method === 'get' && r.path === '/api/lakebase-query/:key')!;
  const get = (key: string, query: Record<string, string> = {}) => runChain(route.handlers, { params: { key }, query });
  return { calls, get };
}

const LIST_DEFAULTS = {
  search: '',
  status: '',
  review: '',
  category: '',
  issue: '',
  sort: '',
  page_size: '25',
  page_offset: '0',
  refresh_token: '1',
};

describe('the old query endpoint', () => {
  it('sees every use of the query hook: all are plain string literals, and none was added or dropped unseen', () => {
    const { keys, dynamic } = clientUses();
    expect(dynamic).toEqual([]);
    const counts: Record<string, number> = {};
    for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
    expect(counts).toEqual(CLIENT_CALLS);
    // three numbers that must agree: the pinned total, the sum of the pinned per-key counts, and a second scan that
    // counts call sites without reading their arguments
    expect(Object.values(CLIENT_CALLS).reduce((sum, n) => sum + n, 0)).toBe(CLIENT_CALL_TOTAL);
    expect(keys).toHaveLength(CLIENT_CALL_TOTAL);
    expect(countCallSites()).toBe(CLIENT_CALL_TOTAL);
  });

  it('ignores comments, trailing ones included, and keeps // inside string literals', () => {
    const code = [
      "const a = useCatalogQuery('product_list', p); // useCatalogQuery('product_list', NO_PARAMETERS)",
      "const url = 'https://example.com/x'; const b = useCatalogQuery('category_tree', p);",
      "const t = `a//b`; /* useCatalogQuery('issue_codes', p) */ const r = /\\/\\//;",
      "// useCatalogQuery('catalog_overview', p)",
    ].join('\n');
    const stripped = withoutComments(code);
    expect(stripped.match(/useCatalogQuery/g)).toHaveLength(2);
    expect(stripped).toContain("'https://example.com/x'");
    expect(stripped).toContain('`a//b`');
    expect(stripped).not.toContain('NO_PARAMETERS');
    expect(stripped).not.toContain('issue_codes');
    expect(stripped).not.toContain('catalog_overview');
  });

  it('only the query hook reads the endpoint: no other client code builds a /api/lakebase-query URL', () => {
    const users = sourceFiles(clientRoot).filter((file) => readFileSync(file, 'utf8').includes('lakebase-query'));
    expect(users.map((file) => file.slice(clientRoot.length + 1))).toEqual(['lib/catalog-query.ts']);
  });

  it('still serves every key the client uses today', async () => {
    const used = keysUsedByTheClient();
    expect(used).toHaveLength(Object.keys(CLIENT_CALLS).length);
    const { calls, get } = mount([{ ean: '1' }]);
    for (const key of used) {
      expect(LEGACY_QUERY_KEYS as readonly string[], key).toContain(key);
      const query: Record<string, string> = {
        ean: '7890000000001',
        subcategory_id: 's1',
        ...LIST_DEFAULTS,
      };
      const reply = await get(key, query);
      expect(reply.status, key).toBe(200);
      expect(reply.body, key).toEqual({ rows: [{ ean: '1' }] });
    }
    expect(calls.length).toBeGreaterThanOrEqual(used.length);
  });

  it('allows only queries that exist, and only the legacy ones: the BE-5 files are served by their own routes', async () => {
    const files = readdirSync(queriesDirectory)
      .filter((name) => name.endsWith('.sql') && !name.startsWith('_'))
      .map((name) => name.replace(/\.sql$/, ''));
    for (const key of LEGACY_QUERY_KEYS) expect(files, key).toContain(key);
    const { get, calls } = mount();
    for (const key of ['catalog_list', 'catalog_facets', 'overview', 'review_first', 'catalog_select_all']) {
      const reply = await get(key, { q: 'x' });
      expect(reply.status, key).toBe(404);
      expect(reply.body, key).toMatchObject({ code: 'LAKEBASE_QUERY_UNAVAILABLE' });
    }
    expect((await get('nope')).status).toBe(404);
    expect((await get('__proto__')).status).toBe(404);
    expect((await get('constructor')).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses bad paging with 400 INVALID_PAGING before any query runs', async () => {
    const { get, calls } = mount();
    for (const paging of [
      { page_size: 'abc' },
      { page_size: '0' },
      { page_size: '-5' },
      { page_size: '1.5' },
      { page_size: '1001' },
      { page_size: '' },
      { page_size: '1e3' },
      { page_offset: '-1' },
      { page_offset: 'x' },
      { page_offset: '1.5' },
      { page_offset: '99999999999' },
      { page_offset: '' },
    ]) {
      const reply = await get('product_list', { ...LIST_DEFAULTS, ...paging });
      expect(reply.status, JSON.stringify(paging)).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_PAGING' });
    }
    expect(calls).toEqual([]);
  });

  it('accepts the page sizes of the old screen and a deep offset', async () => {
    const { get } = mount();
    for (const paging of [
      { page_size: '25', page_offset: '0' },
      { page_size: '50', page_offset: '50' },
      { page_size: '100', page_offset: '99900' },
    ]) {
      expect((await get('product_list', { ...LIST_DEFAULTS, ...paging })).status).toBe(200);
    }
  });

  it('still answers 400 MISSING_QUERY_PARAMETER for a missing parameter', async () => {
    const { get } = mount();
    const reply = await get('product_detail', {});
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ code: 'MISSING_QUERY_PARAMETER' });
  });
});
