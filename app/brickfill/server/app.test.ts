import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPlugins } from './app';

const named = (plugins: ReturnType<typeof createPlugins>, name: string) =>
  plugins.find((plugin) => (plugin as unknown as { name: string }).name === name) as unknown as {
    config: Record<string, unknown>;
  };

describe('createPlugins', () => {
  it('is the production wiring by default: no host override, no password pool', () => {
    const plugins = createPlugins({ evidenceRoot: undefined, manualEvidenceRoot: undefined });
    expect(named(plugins, 'server').config.host).toBeUndefined();
    expect(named(plugins, 'lakebase').config.pool).toBeUndefined();
  });

  it('passes the host and the pool a caller asks for (the dev entry binds loopback and uses a password pool)', () => {
    const pool = {
      host: '127.0.0.1',
      port: 54329,
      database: 'd',
      user: 'u',
      password: 'p',
      sslMode: 'disable' as const,
    };
    const plugins = createPlugins({
      evidenceRoot: undefined,
      manualEvidenceRoot: undefined,
      host: '127.0.0.1',
      lakebase: { pool },
    });
    expect(named(plugins, 'server').config.host).toBe('127.0.0.1');
    expect(named(plugins, 'lakebase').config.pool).toEqual(pool);
  });
});

describe('the production entry knows nothing about the dev code', () => {
  it.each(['server.ts', 'app.ts'])('%s has no reference to server/dev, the fixture flag or X-Dev-User', (file) => {
    const source = readFileSync(join(__dirname, file), 'utf8');
    expect(source).not.toMatch(/\.\/dev\/|BRICKFILL_FIXTURE|X-Dev-User|fixture/i);
  });
  it('server.ts only starts the app', () => {
    const source = readFileSync(join(__dirname, 'server.ts'), 'utf8');
    expect(source).toContain("from './app'");
  });
});
