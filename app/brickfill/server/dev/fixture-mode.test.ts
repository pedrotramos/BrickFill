import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyFixtureEnv, fixtureConfig, fixtureWorkspaceClient, isFixtureMode } from './fixture-mode';

describe('isFixtureMode: the flag only counts in development', () => {
  it.each([
    [{ BRICKFILL_FIXTURE: '1', NODE_ENV: 'development' }, true],
    [{ BRICKFILL_FIXTURE: '1', NODE_ENV: 'production' }, false],
    [{ BRICKFILL_FIXTURE: '1', NODE_ENV: 'test' }, false],
    [{ BRICKFILL_FIXTURE: '1' }, false],
    [{ BRICKFILL_FIXTURE: 'true', NODE_ENV: 'development' }, false],
    [{ BRICKFILL_FIXTURE: '', NODE_ENV: 'development' }, false],
    [{ NODE_ENV: 'development' }, false],
  ])('%j -> %s', (env, expected) => {
    expect(isFixtureMode(env)).toBe(expected);
  });
});

describe('fixtureConfig', () => {
  const dev = { BRICKFILL_FIXTURE: '1', NODE_ENV: 'development' };

  it('is undefined outside development, whatever else is set (production never gets a password pool)', () => {
    const own = { BRICKFILL_FIXTURE_PG_HOST: 'localhost', BRICKFILL_FIXTURE_PG_PASSWORD: 'x' };
    expect(fixtureConfig({ ...dev, ...own, NODE_ENV: 'production' })).toBeUndefined();
    expect(fixtureConfig({ NODE_ENV: 'production', ...own })).toBeUndefined();
    expect(fixtureConfig({ BRICKFILL_FIXTURE: '1', ...own })).toBeUndefined();
  });

  it('defaults to the docker-compose.dev.yml database on loopback, with a password and no TLS', () => {
    const config = fixtureConfig(dev);
    expect(config?.pool).toMatchObject({
      host: '127.0.0.1',
      port: 54329,
      database: 'brickfill',
      user: 'brickfill',
      password: 'brickfill',
      sslMode: 'disable',
    });
  });

  it('reads the five BRICKFILL_FIXTURE_PG_* variables', () => {
    const config = fixtureConfig({
      ...dev,
      BRICKFILL_FIXTURE_PG_HOST: 'localhost',
      BRICKFILL_FIXTURE_PG_PORT: '6543',
      BRICKFILL_FIXTURE_PG_DATABASE: 'other',
      BRICKFILL_FIXTURE_PG_USER: 'me',
      BRICKFILL_FIXTURE_PG_PASSWORD: 'p@ss',
    });
    expect(config?.pool).toMatchObject({
      host: 'localhost',
      port: 6543,
      database: 'other',
      user: 'me',
      password: 'p@ss',
    });
  });

  it.each([
    'instance-1234.database.cloud.databricks.com',
    '10.0.0.5',
    '127.0.0.1.evil.example',
    '0.0.0.0',
    'LOCALHOST.evil.example',
  ])('refuses a database that is not on this machine: %s', (host) => {
    expect(() => fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_HOST: host })).toThrow(/loopback/i);
  });

  it.each(['::1', 'localhost', 'LocalHost', '127.0.0.1'])('accepts the loopback host %s', (host) => {
    expect(fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_HOST: host })?.pool.host).toBeDefined();
  });

  it.each(['abc', '0', '70000', '-1', '54329x', '5432.5'])('rejects the port %j', (port) => {
    expect(() => fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_PORT: port })).toThrow(/BRICKFILL_FIXTURE_PG_PORT/);
  });

  it('ignores empty variables and falls back to the defaults', () => {
    expect(
      fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_HOST: '', BRICKFILL_FIXTURE_PG_PORT: ' ' })?.pool
    ).toMatchObject({
      host: '127.0.0.1',
      port: 54329,
    });
  });

  it('defaults the dataset profile to full and accepts no-signals only', () => {
    expect(fixtureConfig(dev)?.profile).toBe('full');
    expect(fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PROFILE: 'no-signals' })?.profile).toBe('no-signals');
    expect(() => fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PROFILE: 'weird' })).toThrow(/BRICKFILL_FIXTURE_PROFILE/);
  });

  it('reset is opt-in', () => {
    expect(fixtureConfig(dev)?.reset).toBe(false);
    expect(fixtureConfig({ ...dev, BRICKFILL_FIXTURE_RESET: '1' })?.reset).toBe(true);
  });
});

describe('offline Databricks identity', () => {
  it('sets only a workspace id, never a host or token, and never overrides what exists', () => {
    const env: NodeJS.ProcessEnv = {};
    applyFixtureEnv(env);
    expect(env.DATABRICKS_WORKSPACE_ID).toBe('fixture');
    expect(env.DATABRICKS_TOKEN).toBeUndefined();
    expect(env.DATABRICKS_HOST).toBeUndefined();
    const own: NodeJS.ProcessEnv = { DATABRICKS_WORKSPACE_ID: '123' };
    applyFixtureEnv(own);
    expect(own.DATABRICKS_WORKSPACE_ID).toBe('123');
  });

  it('gives AppKit a stub workspace client that needs no network', async () => {
    const client = fixtureWorkspaceClient() as unknown as { currentUser: { me(): Promise<{ id: string }> } };
    await expect(client.currentUser.me()).resolves.toMatchObject({ id: 'fixture' });
  });
});

describe('server.ts keeps the dev code out of production', () => {
  it('loads the dev setup with a dynamic import behind the flag', () => {
    const server = readFileSync(join(__dirname, '..', 'server.ts'), 'utf8');
    expect(server).not.toMatch(/^import .* from '\.\/dev\/(?!fixture-mode)/m);
    expect(server).toMatch(/await import\('\.\/dev\/setup'\)/);
  });
});
