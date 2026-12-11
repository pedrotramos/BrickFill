import { createHash } from 'node:crypto';
import react from '@vitejs/plugin-react';
import { afterEach, describe, expect, it } from 'vitest';
import { clearCspExtensions, securityHeaders } from '../security/headers';
import { devCspExtension, registerDevCsp } from './csp';

afterEach(() => clearCspExtensions());

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

describe('devCspExtension', () => {
  it('allows the React refresh preamble Vite injects inline, by hash (no unsafe-inline)', async () => {
    const extension = await devCspExtension();
    const preamble = (react as unknown as { preambleCode: string }).preambleCode.replace('__BASE__', '/');
    expect(extension.scriptSrc).toEqual([sha256(preamble)]);
    expect(extension.scriptSrc?.join(' ')).not.toContain('unsafe');
  });

  it('allows the HMR websocket on loopback, whatever port Vite found free', async () => {
    expect((await devCspExtension()).connectSrc).toEqual(['ws://localhost:*', 'ws://127.0.0.1:*']);
  });
});

describe('registerDevCsp', () => {
  function csp(env: NodeJS.ProcessEnv) {
    const headers = new Map<string, string>();
    securityHeaders(env)(
      {} as never,
      { setHeader: (name: string, value: string) => void headers.set(name.toLowerCase(), value) } as never,
      () => undefined
    );
    return headers.get('content-security-policy') ?? '';
  }

  it('makes the development CSP allow the preamble and the websocket', async () => {
    await registerDevCsp({ NODE_ENV: 'development' });
    const policy = csp({ NODE_ENV: 'development' });
    expect(policy).toMatch(/script-src 'self' 'sha256-[^']+' 'sha256-[^']+'/);
    expect(policy).toContain("connect-src 'self' ws://localhost:* ws://127.0.0.1:*");
  });

  it('does nothing outside development', async () => {
    await registerDevCsp({ NODE_ENV: 'production' });
    expect(csp({ NODE_ENV: 'development' })).not.toContain('connect-src');
  });
});
