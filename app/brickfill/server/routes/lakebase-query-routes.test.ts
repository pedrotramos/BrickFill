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

/** Every key the client reads today, taken from its source so a new use cannot slip past the allow-list. */
function keysUsedByTheClient(): string[] {
  const keys = new Set<string>();
  for (const file of sourceFiles(clientRoot)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/useCatalogQuery\(\s*'([a-z_]+)'/g)) keys.add(match[1]!);
  }
  return [...keys].sort();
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
  it('still serves every key the client uses today', async () => {
    const used = keysUsedByTheClient();
    expect(used.length).toBeGreaterThanOrEqual(10);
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
