import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { runMigrations } from '../db/migrate';
import { seedAppSettings } from './seed';

/** BRICKFILL_TEST_PG=1 with BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD: a throwaway database. */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const connection = {
  host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
  port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
  database: process.env.BRICKFILL_TEST_PG_DATABASE,
  user: process.env.BRICKFILL_TEST_PG_USER,
  password: process.env.BRICKFILL_TEST_PG_PASSWORD,
};

describe.skipIf(!enabled)('app_settings seed on Postgres', () => {
  const tag = `bfr_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const S = schemas.app.sql;
  let pool: pg.Pool;
  const defaults = { contentLanguage: 'es', catalogLanguage: 'es', contentProfile: 'default', market: 'MX' };

  beforeAll(async () => {
    pool = new pg.Pool({ ...connection, max: 2 });
    await runMigrations(pool, { directory: join(__dirname, '..', 'migrations'), schemas });
  });
  afterAll(async () => {
    for (const schema of Object.values(schemas)) await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    await pool.end();
  });

  it('creates the row from the deployment defaults on the first start and never touches it again', async () => {
    expect(await seedAppSettings(pool, S, defaults)).toBe(true);
    const row = (await pool.query(`SELECT * FROM ${S}.app_settings WHERE id = 1`)).rows[0];
    expect(row).toMatchObject({
      content_language: 'es',
      catalog_language: null,
      content_profile: 'default',
      market: 'MX',
      version: 1,
    });
    const events = Number(
      (await pool.query(`SELECT count(*)::int AS n FROM ${S}.settings_event WHERE scope = 'global'`)).rows[0].n
    );
    expect(events).toBe(4);
    const recorded = (
      await pool.query(
        `SELECT field_key, before_value, after_value, actor, reason FROM ${S}.settings_event WHERE scope = 'global' ORDER BY id`
      )
    ).rows;
    expect(recorded).toEqual(
      ['content_language', 'catalog_language', 'content_profile', 'market'].map((field_key) => ({
        field_key,
        before_value: null,
        after_value: { content_language: 'es', catalog_language: null, content_profile: 'default', market: 'MX' }[
          field_key
        ],
        actor: 'seed:deployment-defaults',
        reason: 'Seeded from the deployment defaults',
      }))
    );

    await pool.query(`UPDATE ${S}.app_settings SET market = 'BR', version = 2 WHERE id = 1`);
    expect(await seedAppSettings(pool, S, { ...defaults, market: 'US' })).toBe(false);
    const after = (await pool.query(`SELECT market, version FROM ${S}.app_settings`)).rows;
    expect(after).toEqual([{ market: 'BR', version: 2 }]);
    expect(
      Number((await pool.query(`SELECT count(*)::int AS n FROM ${S}.settings_event WHERE scope = 'global'`)).rows[0].n)
    ).toBe(events);
  });
});
