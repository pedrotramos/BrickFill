import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RulesApiError,
  conflictKind,
  keyConflictOf,
  loadCriticalityRead,
  loadExplain,
  loadTemplatesOnce,
  parseCriticality,
} from './rules-api';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

describe('parseCriticality', () => {
  it('reads the attributes the server returns and drops malformed rows', () => {
    const rows = parseCriticality({
      subcategoryId: 'S-HEAD',
      attributes: [
        {
          attributeId: 'color',
          name: 'Color',
          unit: null,
          role: null,
          default: 'STANDARD',
          override: null,
          effective: 'STANDARD',
          revision: 0,
        },
        { attributeId: 'size', default: 'CRITICAL', override: 'EDITORIAL', effective: 'EDITORIAL', revision: 3 },
        { attributeId: 'bad', default: 'NOPE', effective: 'STANDARD' },
        null,
        'x',
      ],
    });
    expect(rows.map((row) => [row.attributeId, row.override, row.effective, row.revision])).toEqual([
      ['color', null, 'STANDARD', 0],
      ['size', 'EDITORIAL', 'EDITORIAL', 3],
    ]);
  });

  it('is empty for anything that is not a list', () => {
    expect(parseCriticality(null)).toEqual([]);
    expect(parseCriticality({ attributes: 'x' })).toEqual([]);
  });
});

describe('409 on the rules routes', () => {
  it('tells a template/override collision (keys) from a stale revision (version)', () => {
    const keys = new RulesApiError('x', 409, 'RULE_CONFLICT', {
      code: 'RULE_CONFLICT',
      keys: ['title_order'],
      templateId: 'h',
      templateRevision: 2,
    });
    const version = new RulesApiError('x', 409, 'RULE_CONFLICT', { code: 'RULE_CONFLICT', conflict: { by: 'a' } });
    expect(conflictKind(keys)).toBe('keys');
    expect(keyConflictOf(keys)?.templateId).toBe('h');
    expect(conflictKind(version)).toBe('version');
    expect(keyConflictOf(version)).toBeNull();
    expect(conflictKind(new RulesApiError('x', 500, null, null))).toBeNull();
    expect(conflictKind(new Error('x'))).toBeNull();
  });
});

describe('loadExplain', () => {
  it('fails with a typed error when the body is not an explain', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ nope: true }))
    );
    await expect(loadExplain('S-HEAD')).rejects.toMatchObject({ status: 502, code: 'RULES_LOAD_FAILED' });
  });

  it('keeps the response body of a refused request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ code: 'RULE_TARGET_NOT_FOUND', error: 'x' }, 404))
    );
    await expect(loadExplain('NOPE')).rejects.toMatchObject({ status: 404, code: 'RULE_TARGET_NOT_FOUND' });
  });

  it('encodes the category id as one path segment', async () => {
    const fetchMock = vi.fn((_url: string) => json({ code: 'X' }, 404));
    vi.stubGlobal('fetch', fetchMock);
    await loadExplain('a/b c').catch(() => undefined);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/rules/a%2Fb%20c');
  });
});

describe('loadTemplatesOnce', () => {
  it('shares one read between callers that ask while it is under way', async () => {
    const fetchMock = vi.fn(() => json({ templates: [], manifest: {}, canEdit: false, history: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([loadTemplatesOnce(), loadTemplatesOnce(), loadTemplatesOnce()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await loadTemplatesOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('loadCriticalityRead', () => {
  it('returns the rows when the read works', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ attributes: [{ attributeId: 'a', default: 'STANDARD', effective: 'STANDARD' }] }))
    );
    const read = await loadCriticalityRead('S-HEAD');
    expect(read.error).toBeNull();
    expect(read.rows.map((row) => row.attributeId)).toEqual(['a']);
  });

  it('never hides a failure: a 500 comes back as an error to show, with no rows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ code: 'REVIEW_LOAD_FAILED', error: 'x' }, 500))
    );
    const read = await loadCriticalityRead('S-HEAD');
    expect(read.rows).toEqual([]);
    expect(read.error).toEqual(expect.any(String));
    expect(read.error).not.toBe('');
  });

  it('a lost connection is an error too', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    );
    expect((await loadCriticalityRead('S-HEAD')).error).toEqual(expect.any(String));
  });
});
