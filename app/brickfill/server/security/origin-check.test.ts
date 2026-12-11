import { describe, expect, it } from 'vitest';
import { ERROR_MESSAGES, isErrorCode } from '../http-errors';
import { isUploadRoute, originCheck, UPLOAD_HEADER } from './origin-check';

interface Call {
  status?: number;
  body?: { code: string; error: string };
  next: boolean;
}

function run(
  request: { method: string; path?: string; headers?: Record<string, string> },
  env: NodeJS.ProcessEnv = {}
): Call {
  const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const call: Call = { next: false };
  originCheck(env)(
    {
      method: request.method,
      path: request.path ?? '/api/products/1234567890123/review',
      header: (name: string) => headers[name.toLowerCase()],
    } as never,
    {
      status(code: number) {
        call.status = code;
        return this;
      },
      json(body: Call['body']) {
        call.body = body;
      },
    } as never,
    () => {
      call.next = true;
    }
  );
  return call;
}

const same = { Host: 'brickfill.example.com', Origin: 'https://brickfill.example.com' };

describe('originCheck', () => {
  it('lets reads through whatever the origin', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(run({ method, headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } }).next).toBe(
        true
      );
    }
  });

  it('lets a same-origin write through', () => {
    expect(run({ method: 'POST', headers: { ...same, 'Sec-Fetch-Site': 'same-origin' } }).next).toBe(true);
    expect(run({ method: 'PUT', headers: same }).next).toBe(true);
  });

  it('lets a write with neither Origin nor Fetch Metadata through (non-browser client)', () => {
    expect(run({ method: 'POST', headers: { Host: 'brickfill.example.com' } }).next).toBe(true);
  });

  it('refuses a write with a foreign Origin with 403', () => {
    const call = run({ method: 'POST', headers: { Host: 'brickfill.example.com', Origin: 'https://evil.example' } });
    expect(call.next).toBe(false);
    expect(call.status).toBe(403);
    expect(call.body?.code).toBe('CROSS_ORIGIN_FORBIDDEN');
    expect(isErrorCode(call.body?.code)).toBe(true);
    expect(call.body?.error).toBe(ERROR_MESSAGES.CROSS_ORIGIN_FORBIDDEN);
  });

  it('refuses every write method on Sec-Fetch-Site cross-site, even with a matching Origin', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const call = run({ method, headers: { ...same, 'Sec-Fetch-Site': 'cross-site' } });
      expect(call.status, method).toBe(403);
      expect(call.next).toBe(false);
    }
  });

  it('refuses a null, malformed or look-alike Origin', () => {
    for (const origin of [
      'null',
      'not a url',
      'https://brickfill.example.com.evil.example',
      'http://brickfill.example.com',
    ]) {
      expect(run({ method: 'POST', headers: { Host: 'brickfill.example.com', Origin: origin } }).status, origin).toBe(
        403
      );
    }
  });

  it('follows X-Forwarded-Host when the proxy rewrites Host', () => {
    const headers = { Host: 'internal:8000', 'X-Forwarded-Host': 'brickfill.example.com', Origin: same.Origin };
    expect(run({ method: 'POST', headers }).next).toBe(true);
  });

  it('accepts the extra origins of SECURITY_ALLOWED_ORIGINS', () => {
    const env = { SECURITY_ALLOWED_ORIGINS: 'https://alias.example.com, https://other.example.com' };
    const headers = { Host: 'internal:8000', Origin: 'https://alias.example.com' };
    expect(run({ method: 'POST', headers }, env).next).toBe(true);
    expect(run({ method: 'POST', headers: { ...headers, Origin: 'https://evil.example' } }, env).status).toBe(403);
  });

  it('matches SECURITY_ALLOWED_ORIGINS by scheme as well as host', () => {
    const httpsOnly = { SECURITY_ALLOWED_ORIGINS: 'https://alias.example.com' };
    const httpOnly = { SECURITY_ALLOWED_ORIGINS: 'http://legacy.example.com' };
    expect(
      run({ method: 'POST', headers: { Host: 'internal:8000', Origin: 'http://alias.example.com' } }, httpsOnly).status
    ).toBe(403);
    expect(
      run({ method: 'POST', headers: { Host: 'internal:8000', Origin: 'https://legacy.example.com' } }, httpOnly).status
    ).toBe(403);
  });

  it('rejects Origin values that are not serialized origins', () => {
    for (const origin of [
      'https://brickfill.example.com/path',
      'https://brickfill.example.com?query=1',
      'https://brickfill.example.com#fragment',
      'https://user:password@brickfill.example.com',
    ]) {
      expect(run({ method: 'POST', headers: { Host: 'brickfill.example.com', Origin: origin } }).status, origin).toBe(
        403
      );
    }
  });

  it('ignores SECURITY_ALLOWED_ORIGINS entries that are not bare origins', () => {
    for (const entry of [
      'alias.example.com',
      'https://alias.example.com/',
      'https://alias.example.com/path',
      'https://alias.example.com?x=1',
      'https://user@alias.example.com',
      'ftp://alias.example.com',
      'null',
    ]) {
      const env = { SECURITY_ALLOWED_ORIGINS: entry };
      const headers = { Host: 'internal:8000', Origin: 'https://alias.example.com' };
      expect(run({ method: 'POST', headers }, env).status, entry).toBe(403);
    }
  });

  it('matches an allowed origin with an explicit port exactly', () => {
    const env = { SECURITY_ALLOWED_ORIGINS: 'https://alias.example.com:8443' };
    const headers = { Host: 'internal:8000' };
    expect(run({ method: 'POST', headers: { ...headers, Origin: 'https://alias.example.com:8443' } }, env).next).toBe(
      true
    );
    expect(run({ method: 'POST', headers: { ...headers, Origin: 'https://alias.example.com' } }, env).status).toBe(403);
  });

  it('uses X-Forwarded-Proto for the scheme of the own origin when the proxy sends it', () => {
    const headers = { Host: 'brickfill.example.com', 'X-Forwarded-Proto': 'https' };
    expect(run({ method: 'POST', headers: { ...headers, Origin: 'https://brickfill.example.com' } }).next).toBe(true);
    const plain = { Host: 'brickfill.example.com', 'X-Forwarded-Proto': 'http' };
    expect(run({ method: 'POST', headers: { ...plain, Origin: 'https://brickfill.example.com' } }).status).toBe(403);
  });

  it('normalizes the Host header (case, default port) and refuses a Host that is not a bare host', () => {
    const origin = 'https://brickfill.example.com';
    expect(run({ method: 'POST', headers: { Host: 'BrickFill.example.com:443', Origin: origin } }).next).toBe(true);
    for (const host of ['brickfill.example.com/x', 'u@brickfill.example.com', 'brickfill.example.com:8443']) {
      expect(run({ method: 'POST', headers: { Host: host, Origin: origin } }).status, host).toBe(403);
    }
  });

  it('accepts a loopback Origin only in development', () => {
    const headers = { Host: 'localhost:8000', Origin: 'http://localhost:5173' };
    expect(run({ method: 'POST', headers }, { NODE_ENV: 'development' }).next).toBe(true);
    expect(run({ method: 'POST', headers }, { NODE_ENV: 'production' }).status).toBe(403);
  });
});

describe('upload header', () => {
  const path = '/api/products/1234567890123/attributes/color/evidence-files';

  it('recognizes only the upload route', () => {
    expect(isUploadRoute('POST', path)).toBe(true);
    expect(isUploadRoute('POST', '/api/products/1234567890123/attributes/a%2Fb/evidence-files')).toBe(true);
    expect(isUploadRoute('GET', path)).toBe(false);
    expect(isUploadRoute('POST', '/api/products/1234567890123/attributes/color/evidence')).toBe(false);
  });

  it('requires X-BrickFill-Upload on the upload route', () => {
    const call = run({ method: 'POST', path, headers: same });
    expect(call.status).toBe(403);
    expect(call.body?.code).toBe('UPLOAD_HEADER_REQUIRED');
    expect(call.body?.error).toBe(ERROR_MESSAGES.UPLOAD_HEADER_REQUIRED);
    expect(run({ method: 'POST', path, headers: { ...same, [UPLOAD_HEADER]: '1' } }).next).toBe(true);
  });

  it('refuses an empty header value', () => {
    expect(run({ method: 'POST', path, headers: { ...same, [UPLOAD_HEADER]: '' } }).status).toBe(403);
  });

  it('does not ask other writes for it', () => {
    expect(run({ method: 'POST', headers: same }).next).toBe(true);
  });
});
