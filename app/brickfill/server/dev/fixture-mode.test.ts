import { describe, expect, it } from 'vitest';
import {
  applyFixtureEnv,
  fixtureConfig,
  fixtureWorkspaceClient,
  isFixtureMode,
  isLoopbackHost,
  resolveFixtureHost,
} from './fixture-mode';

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
    '::ffff:10.0.0.1',
  ])('refuses a database that is not on this machine: %s', (host) => {
    expect(() => fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_HOST: host })).toThrow(/loopback/i);
  });

  it.each(['::1', 'localhost', 'LocalHost', '127.0.0.1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '127.4.5.6'])(
    'accepts the loopback host %s',
    (host) => {
      expect(fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_HOST: host })?.pool.host).toBeDefined();
    }
  );

  it.each(['abc', '0', '70000', '-1', '54329x', '5432.5', '1023', '054329', '0x1000', '+54329', '1e4', '65536'])(
    'rejects the port %j',
    (port) => {
      expect(() => fixtureConfig({ ...dev, BRICKFILL_FIXTURE_PG_PORT: port })).toThrow(/BRICKFILL_FIXTURE_PG_PORT/);
    }
  );

  it('binds the HTTP server to loopback only and says so in the config', () => {
    expect(fixtureConfig(dev)?.serverHost).toBe('127.0.0.1');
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

describe('isLoopbackHost: every textual form of a loopback address, nothing else', () => {
  it.each([
    '127.0.0.1',
    '127.1.2.3',
    '127.255.255.254',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '::0001',
    '0::1',
    '::ffff:127.0.0.1',
    '::FFFF:127.9.9.9',
    '::ffff:7f00:1',
    'localhost',
    'LOCALHOST',
  ])('accepts %s', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    '',
    ' ',
    '128.0.0.1',
    '126.255.255.255',
    '0.0.0.0',
    '10.0.0.1',
    '::',
    '::2',
    '1::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '::ffff:128.0.0.1',
    '::ffff:a00:1',
    '::127.0.0.1',
    '::1%lo0',
    '127.1',
    '0x7f.0.0.1',
    '2130706433',
    '127.0.0.1.',
    '127.0.0.256',
    'localhost.',
    'localhost.evil.example',
    'evil-localhost',
    '127.0.0.1.nip.io',
    '[::1',
    '::1]',
  ])('rejects %j', (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe('resolveFixtureHost: the name localhost must resolve to loopback only', () => {
  const config = () =>
    fixtureConfig({ BRICKFILL_FIXTURE: '1', NODE_ENV: 'development', BRICKFILL_FIXTURE_PG_HOST: 'localhost' })!;
  const answer =
    (...addresses: string[]) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

  it('connects to the resolved loopback address, not to the name (no second lookup to poison)', async () => {
    const resolved = await resolveFixtureHost(config(), answer('127.0.0.1', '::1'));
    expect(resolved.pool.host).toBe('127.0.0.1');
  });
  it('refuses when any answer is not loopback', async () => {
    await expect(resolveFixtureHost(config(), answer('127.0.0.1', '10.0.0.5'))).rejects.toThrow(/loopback/i);
    await expect(resolveFixtureHost(config(), answer('93.184.216.34'))).rejects.toThrow(/loopback/i);
  });
  it('refuses an empty answer and a failed lookup', async () => {
    await expect(resolveFixtureHost(config(), answer())).rejects.toThrow(/loopback/i);
    await expect(
      resolveFixtureHost(config(), async () => {
        throw new Error('ENOTFOUND');
      })
    ).rejects.toThrow(/localhost/i);
  });
  it('leaves an IP literal alone and never looks it up', async () => {
    const literal = fixtureConfig({
      BRICKFILL_FIXTURE: '1',
      NODE_ENV: 'development',
      BRICKFILL_FIXTURE_PG_HOST: '::1',
    })!;
    const never = async () => {
      throw new Error('no lookup expected');
    };
    expect((await resolveFixtureHost(literal, never)).pool.host).toBe('::1');
  });
});
