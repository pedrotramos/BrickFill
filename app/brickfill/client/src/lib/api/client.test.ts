import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApiError } from '../api-errors';
import { ConflictError, createApiClient, parseConflict } from './client';

const Thing = z.object({ id: z.string() });

function fakeFetch(status: number, body: unknown, calls: { url: string; init?: RequestInit }[] = []) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

describe('api client', () => {
  it('returns the parsed body and ignores unknown fields', async () => {
    const api = createApiClient(fakeFetch(200, { id: 'a', extra: true }));
    await expect(api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' })).resolves.toEqual({
      id: 'a',
    });
  });

  it('sends JSON bodies with the method and content type', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = createApiClient(fakeFetch(200, { id: 'a' }, calls));
    await api.request('/api/thing', Thing, { method: 'PUT', body: { a: 1 }, fallbackKey: 'errors:INTERNAL_ERROR' });
    expect(calls[0].init?.method).toBe('PUT');
    expect(calls[0].init?.body).toBe('{"a":1}');
    expect(new Headers(calls[0].init?.headers).get('Content-Type')).toBe('application/json');
  });

  it('throws an ApiError with the server code when the response is not 2xx', async () => {
    const api = createApiClient(fakeFetch(403, { code: 'FORBIDDEN', error: 'Not allowed' }));
    const error = await api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(ConflictError);
    expect(error.status).toBe(403);
    expect(error.code).toBe('FORBIDDEN');
  });

  it('throws a ConflictError carrying who, when and what changed on a 409', async () => {
    const api = createApiClient(
      fakeFetch(409, {
        code: 'STALE_REVIEW',
        error: 'Changed',
        conflict: {
          by: 'ana@example.com',
          at: '2026-12-11T10:00:00Z',
          changes: [{ field: 'title' }],
          latestEventId: 'e9',
        },
      })
    );
    const error = await api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.status).toBe(409);
    expect(error.conflict).toEqual({
      by: 'ana@example.com',
      at: '2026-12-11T10:00:00Z',
      changes: [{ field: 'title', label: null, before: null, after: null }],
      latestEventId: 'e9',
    });
  });

  it('still reports a 409 without conflict details as a conflict with nothing known', async () => {
    const api = createApiClient(fakeFetch(409, { code: 'STALE_REVIEW', error: 'Changed' }));
    const error = await api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.conflict).toEqual({ by: null, at: null, changes: [], latestEventId: null });
  });

  it('refuses a 2xx body that does not match the schema', async () => {
    const api = createApiClient(fakeFetch(200, { id: 42 }));
    const error = await api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
  });

  it('refuses a 2xx body that is not JSON (an HTML page from a proxy)', async () => {
    const api = createApiClient(fakeFetch(200, '<html>login</html>'));
    const error = await api.request('/api/thing', Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
  });

  it('only calls same-origin API paths', async () => {
    const api = createApiClient(fakeFetch(200, { id: 'a' }));
    for (const url of ['https://evil.example/api/x', '//evil.example/api', 'javascript:alert(1)', 'api/x']) {
      await expect(api.request(url, Thing, { fallbackKey: 'errors:INTERNAL_ERROR' }), url).rejects.toThrow();
    }
  });
});

describe('parseConflict', () => {
  it('reads hostile or partial conflict payloads without throwing', () => {
    expect(parseConflict(null)).toEqual({ by: null, at: null, changes: [], latestEventId: null });
    expect(parseConflict({ by: 7, changes: 'x' })).toEqual({ by: null, at: null, changes: [], latestEventId: null });
    expect(parseConflict({ changes: [{ field: 'a', before: 1, after: { x: 1 } }, 'junk'] }).changes).toEqual([
      { field: 'a', label: null, before: '1', after: '{"x":1}' },
    ]);
  });
});
