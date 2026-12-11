import { describe, expect, it } from 'vitest';
import { buildCsp, cspMode, securityHeaders } from './headers';

function directives(csp: string): Map<string, string> {
  return new Map(
    csp.split(';').map((part) => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values.join(' ')] as const;
    })
  );
}

function run(env: NodeJS.ProcessEnv) {
  const headers = new Map<string, string>();
  let called = false;
  securityHeaders(env)(
    {} as never,
    { setHeader: (name: string, value: string) => void headers.set(name.toLowerCase(), value) } as never,
    () => {
      called = true;
    }
  );
  return { headers, called };
}

describe('buildCsp', () => {
  it('locks the page down to its own origin', () => {
    const csp = directives(buildCsp({}));
    expect(csp.get('default-src')).toBe("'self'");
    expect(csp.get('img-src')).toBe("'self' data: blob:");
    expect(csp.get('frame-ancestors')).toBe("'none'");
    expect(csp.get('base-uri')).toBe("'none'");
    expect(csp.get('object-src')).toBe("'none'");
    expect(csp.get('script-src') ?? "'self'").toBe("'self'");
  });

  it('adds only the origin of an https customer logo to img-src', () => {
    const env = { BRAND_CUSTOMER_LOGO_URL: 'https://cdn.customer.example/brand/logo.svg?v=3' };
    expect(directives(buildCsp(env)).get('img-src')).toBe("'self' data: blob: https://cdn.customer.example");
  });

  it('ignores a relative, non-https, malformed or injecting logo URL', () => {
    for (const value of [
      '/assets/logo.svg',
      'http://cdn.customer.example/logo.png',
      'not a url',
      "https://x.example; script-src *'",
      'javascript:alert(1)',
      '',
    ]) {
      expect(directives(buildCsp({ BRAND_CUSTOMER_LOGO_URL: value })).get('img-src'), value).toBe("'self' data: blob:");
    }
  });
});

describe('cspMode', () => {
  it('enforces by default and for any unknown value', () => {
    expect(cspMode({})).toBe('enforce');
    expect(cspMode({ CSP_MODE: 'nonsense' })).toBe('enforce');
    expect(cspMode({ CSP_MODE: 'ENFORCE' })).toBe('enforce');
  });
  it('reads report-only', () => {
    expect(cspMode({ CSP_MODE: 'report-only' })).toBe('report-only');
    expect(cspMode({ CSP_MODE: ' Report-Only ' })).toBe('report-only');
  });
});

describe('securityHeaders', () => {
  it('sets the full header set and calls next', () => {
    const { headers, called } = run({});
    expect(called).toBe(true);
    expect(headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(headers.has('content-security-policy-report-only')).toBe(false);
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('referrer-policy')).toBeTruthy();
    expect(headers.get('permissions-policy')).toContain('camera=()');
    expect(headers.get('permissions-policy')).toContain('microphone=()');
  });

  it('uses the report-only header, and not the enforcing one, in report-only mode', () => {
    const { headers } = run({ CSP_MODE: 'report-only' });
    expect(headers.get('content-security-policy-report-only')).toContain("default-src 'self'");
    expect(headers.has('content-security-policy')).toBe(false);
    expect(headers.get('x-content-type-options')).toBe('nosniff');
  });
});
