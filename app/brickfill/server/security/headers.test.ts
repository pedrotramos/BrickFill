import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APPKIT_CONFIG_SCRIPT_HASH,
  buildCsp,
  clearCspExtensions,
  cspMode,
  registerCspExtension,
  securityHeaders,
} from './headers';

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const DEV_EXTENSION = { scriptSrc: ["'sha256-devpreamble='"], connectSrc: ['ws://localhost:*', 'ws://127.0.0.1:*'] };

afterEach(() => clearCspExtensions());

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
    expect(csp.get('script-src')).toBe(`'self' ${APPKIT_CONFIG_SCRIPT_HASH}`);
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

describe('production CSP stays strict', () => {
  const extension = DEV_EXTENSION;

  it('allows no inline script except the one AppKit injects, by hash, and has no ws or unsafe source', () => {
    for (const env of [{}, { NODE_ENV: 'production' }]) {
      const csp = directives(buildCsp(env));
      expect(csp.get('script-src'), JSON.stringify(env)).toBe(`'self' ${APPKIT_CONFIG_SCRIPT_HASH}`);
      expect(csp.has('connect-src'), 'connect-src falls back to default-src').toBe(false);
      expect(buildCsp(env)).not.toMatch(/unsafe-inline.*script|ws:|wss:|unsafe-eval/);
      expect(csp.get('script-src')).not.toContain('unsafe');
    }
  });

  it('ignores a registered extension unless NODE_ENV is exactly development', () => {
    registerCspExtension(extension);
    for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { NODE_ENV: 'Development' }]) {
      const headers = run(env).headers;
      const csp = directives(headers.get('content-security-policy') ?? '');
      expect(csp.get('script-src'), JSON.stringify(env)).toBe(`'self' ${APPKIT_CONFIG_SCRIPT_HASH}`);
      expect(csp.has('connect-src'), JSON.stringify(env)).toBe(false);
    }
  });
});

describe('development CSP', () => {
  it('adds the registered script sources and connect-src for the HMR websocket, only in development', () => {
    registerCspExtension(DEV_EXTENSION);
    const csp = directives(run({ NODE_ENV: 'development' }).headers.get('content-security-policy') ?? '');
    expect(csp.get('script-src')).toBe(`'self' ${APPKIT_CONFIG_SCRIPT_HASH} 'sha256-devpreamble='`);
    expect(csp.get('connect-src')).toBe("'self' ws://localhost:* ws://127.0.0.1:*");
    // everything else is as strict as in production
    expect(csp.get('default-src')).toBe("'self'");
    expect(csp.get('frame-ancestors')).toBe("'none'");
    expect(csp.get('object-src')).toBe("'none'");
  });

  it('is the production policy when nothing is registered', () => {
    expect(run({ NODE_ENV: 'development' }).headers.get('content-security-policy')).toBe(
      buildCsp({ NODE_ENV: 'development' })
    );
    expect(directives(buildCsp({ NODE_ENV: 'development' })).has('connect-src')).toBe(false);
  });

  it('applies to report-only mode too', () => {
    registerCspExtension(DEV_EXTENSION);
    const headers = run({ NODE_ENV: 'development', CSP_MODE: 'report-only' }).headers;
    expect(headers.get('content-security-policy-report-only')).toContain("connect-src 'self' ws://localhost:*");
  });
});

/**
 * Bodies of the attribute-less `<script>` elements of a trusted HTML snippet (AppKit's own output), in order: the
 * executable inline scripts a CSP hash has to cover. Plain string scanning, not a sanitizer; tag names are matched
 * case-insensitively on a lower-cased copy, and the bodies are cut from the original text.
 */
function inlineScripts(html: string): string[] {
  const lower = html.toLowerCase();
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const open = lower.indexOf('<script', from);
    if (open < 0) return bodies;
    const openEnd = lower.indexOf('>', open);
    const close = openEnd < 0 ? -1 : lower.indexOf('</script', openEnd);
    if (close < 0) return bodies;
    if (lower.slice(open + '<script'.length, openEnd).trim() === '') bodies.push(html.slice(openEnd + 1, close));
    from = close + '</script'.length;
  }
}

describe('APPKIT_CONFIG_SCRIPT_HASH', () => {
  it('is the hash of the inline script AppKit injects into every page, in the installed version', async () => {
    const utils = resolve(process.cwd(), 'node_modules/@databricks/appkit/dist/plugins/server/utils.js');
    const { getConfigScript } = (await import(pathToFileURL(utils).href)) as { getConfigScript(): string };
    const inline = inlineScripts(getConfigScript());
    expect(inline).toHaveLength(1);
    expect(APPKIT_CONFIG_SCRIPT_HASH).toBe(sha256(inline[0]));
  });
});
