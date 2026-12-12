import { afterEach, describe, expect, it, vi } from 'vitest';
import { isErrorCode } from '../http-errors';
import { classify, LIMITS, overrideLimiterKey, rateLimit, TokenBuckets } from './rate-limit';

describe('classify', () => {
  it('puts each request in exactly one class', () => {
    expect(classify('GET', '/api/products')).toBe('read');
    expect(classify('HEAD', '/api/config')).toBe('read');
    expect(classify('PUT', '/api/products/1234567890123/review')).toBe('write');
    expect(classify('DELETE', '/api/settings/category/x')).toBe('write');
    expect(classify('POST', '/api/enrichment/requests')).toBe('enrich');
    expect(classify('POST', '/api/products/1234567890123/attributes/color/evidence-files')).toBe('upload');
  });

  it('does not limit the page, its assets or the health probe', () => {
    expect(classify('GET', '/')).toBeUndefined();
    expect(classify('GET', '/assets/index-abc.js')).toBeUndefined();
    expect(classify('GET', '/health')).toBeUndefined();
  });
});

describe('TokenBuckets', () => {
  it('allows the burst, then refuses with the seconds until the next token', () => {
    const now = 0;
    const buckets = new TokenBuckets({ now: () => now });
    for (let i = 0; i < 10; i += 1) expect(buckets.take('u', 'enrich').allowed).toBe(true);
    const refused = buckets.take('u', 'enrich');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(6); // 10 per minute: one token every 6 s
  });

  it('refills over time and caps at the limit', () => {
    let now = 0;
    const buckets = new TokenBuckets({ now: () => now });
    for (let i = 0; i < 10; i += 1) buckets.take('u', 'enrich');
    now = 6_000;
    expect(buckets.take('u', 'enrich').allowed).toBe(true);
    expect(buckets.take('u', 'enrich').allowed).toBe(false);
    now = 3_600_000;
    for (let i = 0; i < 10; i += 1) expect(buckets.take('u', 'enrich').allowed).toBe(true);
    expect(buckets.take('u', 'enrich').allowed).toBe(false);
  });

  it('keeps users and classes apart', () => {
    const buckets = new TokenBuckets({ now: () => 0 });
    for (let i = 0; i < LIMITS.upload; i += 1) buckets.take('a', 'upload');
    expect(buckets.take('a', 'upload').allowed).toBe(false);
    expect(buckets.take('b', 'upload').allowed).toBe(true);
    expect(buckets.take('a', 'write').allowed).toBe(true);
  });

  it('uses the per-minute limits of the design', () => {
    expect(LIMITS).toEqual({ read: 300, write: 60, enrich: 10, upload: 20 });
  });

  it('forgets users whose buckets are full again, so memory stays bounded', () => {
    let now = 0;
    const buckets = new TokenBuckets({ now: () => now, sweepEvery: 1 });
    for (let i = 0; i < 1000; i += 1) buckets.take(`user-${i}`, 'read');
    expect(buckets.size()).toBe(1000);
    now = 120_000;
    buckets.take('someone', 'read');
    expect(buckets.size()).toBe(1);
  });
});

describe('rateLimit middleware', () => {
  function call(
    middleware: ReturnType<typeof rateLimit>,
    request: { method: string; path: string; headers?: Record<string, string>; ip?: string }
  ) {
    const out: { status?: number; headers: Record<string, string>; body?: { code: string }; next: boolean } = {
      headers: {},
      next: false,
    };
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    middleware(
      { ...request, header: (name: string) => headers[name.toLowerCase()] } as never,
      {
        status(code: number) {
          out.status = code;
          return this;
        },
        setHeader(name: string, value: string) {
          out.headers[name.toLowerCase()] = value;
        },
        json(body: { code: string }) {
          out.body = body;
        },
      } as never,
      () => {
        out.next = true;
      }
    );
    return out;
  }

  it('answers 429 RATE_LIMITED with Retry-After once the class is spent, per user', () => {
    const middleware = rateLimit({ now: () => 0 });
    const request = { method: 'POST', path: '/api/enrichment/requests', headers: { 'x-forwarded-email': 'A@x.com' } };
    for (let i = 0; i < 10; i += 1) expect(call(middleware, request).next).toBe(true);
    const refused = call(middleware, request);
    expect(refused.next).toBe(false);
    expect(refused.status).toBe(429);
    expect(refused.body?.code).toBe('RATE_LIMITED');
    expect(isErrorCode(refused.body?.code)).toBe(true);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // another user, and the same user in lower case, are counted separately / together
    expect(call(middleware, { ...request, headers: { 'x-forwarded-email': 'b@x.com' } }).next).toBe(true);
    expect(call(middleware, { ...request, headers: { 'x-forwarded-email': 'a@x.com' } }).status).toBe(429);
  });

  it('falls back to the address when nobody is identified', () => {
    const middleware = rateLimit({ now: () => 0 });
    const request = { method: 'POST', path: '/api/enrichment/requests', ip: '10.0.0.1' };
    for (let i = 0; i < 10; i += 1) call(middleware, request);
    expect(call(middleware, request).status).toBe(429);
    expect(call(middleware, { ...request, ip: '10.0.0.2' }).next).toBe(true);
  });

  describe('the client header X-Dev-User', () => {
    afterEach(() => overrideLimiterKey(undefined));
    const request = (user: string) => ({
      method: 'POST',
      path: '/api/enrichment/requests',
      ip: '10.0.0.1',
      headers: { 'x-dev-user': user },
    });

    it('is never trusted by the production key, whatever NODE_ENV says', () => {
      vi.stubEnv('NODE_ENV', 'development');
      try {
        const middleware = rateLimit({ now: () => 0 });
        for (let i = 0; i < 10; i += 1) call(middleware, request('admin'));
        // one address, so one bucket: a header cannot mint another
        expect(call(middleware, request('reviewer')).status).toBe(429);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it('skips unlimited paths', () => {
    const middleware = rateLimit({ now: () => 0 });
    for (let i = 0; i < 1000; i += 1) expect(call(middleware, { method: 'GET', path: '/health' }).next).toBe(true);
  });
});
