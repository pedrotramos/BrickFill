import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { installSecurity } from './index';

let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
afterEach(() => server?.close());

// development: the test server speaks plain http on loopback, which only development accepts as an own origin
async function start(env: NodeJS.ProcessEnv = { NODE_ENV: 'development' }) {
  const app = express();
  // routes registered BEFORE the security step, like AppKit's plugin routes and the static assets
  app.get('/api/files/evidence/raw', (_req, res) => void res.send('file'));
  app.get('/assets/app.js', (_req, res) => void res.send('js'));
  installSecurity(app, env);
  app.get('/api/ping', (_req, res) => void res.json({ ok: true }));
  app.post('/api/ping', (_req, res) => void res.json({ ok: true }));
  app.post('/api/products/1234567890123/attributes/color/evidence-files', (_req, res) => void res.status(201).end());
  app.get('/', (_req, res) => void res.send('<html></html>'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server?.once('listening', resolve));
  return `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
}

describe('installSecurity', () => {
  it('sets the headers on every response, including routes registered earlier and 404s', async () => {
    const base = await start();
    for (const path of ['/', '/api/ping', '/api/files/evidence/raw', '/assets/app.js', '/missing']) {
      const response = await fetch(base + path);
      // Express's own 404 page sets a stricter CSP (default-src 'none') of its own: any policy is fine there
      expect(response.headers.get('content-security-policy'), path).toContain(
        path === '/missing' ? 'default-src' : "default-src 'self'"
      );
      expect(response.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
  });

  it('refuses a foreign-origin POST with 403 and lets a same-origin one through', async () => {
    const base = await start();
    const foreign = await fetch(`${base}/api/ping`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ code: 'CROSS_ORIGIN_FORBIDDEN' });
    expect(foreign.headers.get('x-content-type-options')).toBe('nosniff');
    const own = await fetch(`${base}/api/ping`, { method: 'POST', headers: { Origin: base } });
    expect(own.status).toBe(200);
  });

  it('requires the upload header on the upload route', async () => {
    const base = await start();
    const url = `${base}/api/products/1234567890123/attributes/color/evidence-files`;
    expect((await fetch(url, { method: 'POST', body: 'x' })).status).toBe(403);
    expect((await fetch(url, { method: 'POST', body: 'x', headers: { 'X-BrickFill-Upload': '1' } })).status).toBe(201);
  });

  it('answers 429 with Retry-After on a burst of uploads, and keeps the headers on it', async () => {
    const base = await start();
    const url = `${base}/api/products/1234567890123/attributes/color/evidence-files`;
    const headers = { 'X-BrickFill-Upload': '1', 'x-forwarded-email': 'burst@example.com' };
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 25; i += 1) {
      last = await fetch(url, { method: 'POST', body: 'x', headers });
      statuses.push(last.status);
    }
    expect(statuses.filter((status) => status === 201)).toHaveLength(20);
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(last?.headers.get('content-security-policy')).toBeTruthy();
  });
});
