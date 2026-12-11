import { describe, expect, it } from 'vitest';
import { fixtureConfig } from './fixture-mode';
import { fixtureStartOptions } from './entry';

describe('fixtureStartOptions: what the dev entry hands to the app', () => {
  const config = fixtureConfig({ BRICKFILL_FIXTURE: '1', NODE_ENV: 'development' })!;

  it('binds the HTTP server to 127.0.0.1 only: X-Dev-User is an authentication bypass', () => {
    expect(fixtureStartOptions(config).host).toBe('127.0.0.1');
  });
  it('uses the password pool and the offline workspace client, and seeds before the routes', () => {
    const options = fixtureStartOptions(config);
    expect(options.lakebase).toEqual({ pool: config.pool });
    expect(options.client).toBeDefined();
    expect(typeof options.beforeRoutes).toBe('function');
  });
});
