import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import { runMigrations } from '../db/migrate';

/**
 * QA-3 on a real Postgres: the audit trail is append-only (BE-8 F7). Runs when BRICKFILL_TEST_PG=1 with the discrete
 * BRICKFILL_TEST_PG_HOST/_PORT/_DATABASE/_USER/_PASSWORD variables (a throwaway database; never a URL). The connection
 * is the OWNER of the tables, as the app's role is in production: the trigger must refuse the owner too.
 */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
const migrationsDir = join(__dirname, '..', 'migrations');

describe.skipIf(!enabled)('audit tables are append-only, even for their owner (BE-8 F7)', () => {
  const tag = `bfs_${randomBytes(4).toString('hex')}`;
  const schemas = {
    app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
    results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
    serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
  };
  const A = schemas.app.sql;
  const TABLES = ['audit_event', 'settings_event'] as const;
  let pool: pg.Pool;
  const rows = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;

  beforeAll(async () => {
    pool = new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 4,
    });
    await runMigrations(pool, { directory: migrationsDir, schemas });
    await pool.query(
      `INSERT INTO ${A}.audit_event (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id)
       VALUES ('7891234567895', 'REVIEW_UPDATED', 'review.status', 'IN_REVIEW', 'APPROVED', 'Checked.', 'rita@example.com', 'u-2')`
    );
    await pool.query(
      `INSERT INTO ${A}.settings_event (scope, scope_id, field_key, before_value, after_value, reason, actor, actor_id)
       VALUES ('app', 'global', 'content_language', '"en"'::jsonb, '"pt-BR"'::jsonb, 'Store in Brazil.', 'ana@example.com', 'u-1')`
    );
  });

  afterAll(async () => {
    for (const schema of Object.values(schemas)) await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    await pool.end();
  });

  it('is the owner of the tables it cannot change (so a plain REVOKE is not what protects them)', async () => {
    const owners = await rows(
      `SELECT c.relname, pg_get_userbyid(c.relowner) = current_user AS mine
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = ANY($2)`,
      [schemas.app.name, [...TABLES]]
    );
    expect(owners.map((row) => row.mine)).toEqual([true, true]);
  });

  it('keeps an enabled statement-level trigger for UPDATE, DELETE and TRUNCATE on each audit table', async () => {
    const triggers = await rows(
      `SELECT c.relname, t.tgenabled, t.tgtype
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgname LIKE '%append_only'
       ORDER BY c.relname`,
      [schemas.app.name]
    );
    expect(triggers.map((row) => row.relname)).toEqual(['audit_event', 'settings_event']);
    for (const trigger of triggers) {
      expect(trigger.tgenabled, trigger.relname).toBe('O');
      const type = Number(trigger.tgtype);
      expect(type & 1, 'statement-level, not row-level').toBe(0);
      expect(type & 2, 'BEFORE').toBe(2);
      expect(type & 8, 'DELETE').toBe(8);
      expect(type & 16, 'UPDATE').toBe(16);
      expect(type & 32, 'TRUNCATE').toBe(32);
    }
  });

  it.each([
    ['UPDATE', (t: string) => `UPDATE ${A}.${t} SET reason = 'rewritten'`],
    ['UPDATE of a column that identifies the actor', (t: string) => `UPDATE ${A}.${t} SET actor = 'someone-else'`],
    ['UPDATE that touches no row', (t: string) => `UPDATE ${A}.${t} SET reason = 'x' WHERE false`],
    ['DELETE', (t: string) => `DELETE FROM ${A}.${t}`],
    ['DELETE that touches no row', (t: string) => `DELETE FROM ${A}.${t} WHERE false`],
    ['TRUNCATE', (t: string) => `TRUNCATE ${A}.${t}`],
    ['TRUNCATE ... CASCADE', (t: string) => `TRUNCATE ${A}.${t} CASCADE`],
  ])('refuses %s, in or out of a transaction', async (_name, statement) => {
    for (const table of TABLES) {
      await expect(pool.query(statement(table)), table).rejects.toThrow(/append-only/);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query(statement(table)), `${table} in a transaction`).rejects.toThrow(/append-only/);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    expect((await rows(`SELECT reason, actor FROM ${A}.audit_event`))[0]).toEqual({
      reason: 'Checked.',
      actor: 'rita@example.com',
    });
    expect((await rows(`SELECT reason FROM ${A}.settings_event`))[0].reason).toBe('Store in Brazil.');
  });

  it('refuses a data-modifying CTE and an INSERT ... ON CONFLICT DO UPDATE that would rewrite a row', async () => {
    await expect(
      pool.query(`WITH gone AS (DELETE FROM ${A}.audit_event RETURNING 1) SELECT count(*) FROM gone`)
    ).rejects.toThrow(/append-only/);
    const id = (await rows(`SELECT id FROM ${A}.audit_event LIMIT 1`))[0].id;
    await expect(
      pool.query(
        `INSERT INTO ${A}.audit_event (id, product_ean, event_type, actor) VALUES ($1, '1', 'X', 'x')
         ON CONFLICT (id) DO UPDATE SET reason = 'rewritten'`,
        [id]
      )
    ).rejects.toThrow(/append-only|violates/);
    expect((await rows(`SELECT reason FROM ${A}.audit_event WHERE id = $1`, [id]))[0].reason).toBe('Checked.');
  });

  it('still takes new rows (append is the one thing allowed)', async () => {
    const before = Number((await rows(`SELECT count(*) AS n FROM ${A}.audit_event`))[0].n);
    await pool.query(
      `INSERT INTO ${A}.audit_event (product_ean, event_type, actor) VALUES ('7891234567895', 'NOTE', 'x')`
    );
    expect(Number((await rows(`SELECT count(*) AS n FROM ${A}.audit_event`))[0].n)).toBe(before + 1);
  });
});

describe('no code path writes to the audit tables except by INSERT (BE-8 F7)', () => {
  const SERVER = join(__dirname, '..');
  const walk = (directory: string): string[] =>
    readdirSync(directory).flatMap((name) => {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : walk(path);
      return /\.(ts|sql)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
    });

  it('has no UPDATE, DELETE or TRUNCATE of audit_event or settings_event in the server sources or the migrations', () => {
    const offenders = walk(SERVER)
      .map((path) => ({ path: relative(SERVER, path), text: readFileSync(path, 'utf8') }))
      .filter(({ text }) =>
        /\b(UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?\$?\{?[\w.]*\}?\.?(audit_event|settings_event)\b/i.test(
          text
        )
      )
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });
});
