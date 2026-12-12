import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RulesApiError,
  conflictKind,
  keyConflictOf,
  loadExplain,
  loadTemplatesOnce,
  parseCriticality,
  planRuleTest,
  RuleTestUnavailable,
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

describe('planRuleTest', () => {
  it('reads the cost range and the count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ willRun: 18, estimate: { creditsMin: 90, creditsMax: 180 } }))
    );
    await expect(planRuleTest('S-HEAD', { n: 20, overrides: {} })).resolves.toEqual({
      willRun: 18,
      creditsMin: 90,
      creditsMax: 180,
    });
  });

  it('says "unavailable" when the server has no such route yet, and still reports other failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ error: 'nope' }, 404))
    );
    await expect(planRuleTest('S-HEAD', { n: 20, overrides: {} })).rejects.toBeInstanceOf(RuleTestUnavailable);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ code: 'INTERNAL_ERROR', error: 'x' }, 500))
    );
    await expect(planRuleTest('S-HEAD', { n: 20, overrides: {} })).rejects.toMatchObject({ status: 500 });
  });
});
