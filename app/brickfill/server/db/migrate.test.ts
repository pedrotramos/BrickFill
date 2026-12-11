import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresSchema } from '../app-config';
import {
  MigrationError,
  loadMigrations,
  migrationStep,
  renderMigration,
  runMigrations,
  shouldRunMigrations,
  type MigrationPool,
} from './migrate';
import { seedFixture } from '../dev/seed';
import { migrationSteps } from '../routes/registry';

const schemas = (tag: string) => ({
  app: postgresSchema('LAKEBASE_APP_SCHEMA', `${tag}_app`),
  results: postgresSchema('LAKEBASE_RESULTS_SCHEMA', `${tag}_res`),
  serving: postgresSchema('LAKEBASE_SYNC_SCHEMA', `${tag}_srv`),
});

const scratch: string[] = [];
function directoryWith(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'bf-migrate-'));
  scratch.push(directory);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  return directory;
}
afterAll(() => {
  for (const directory of scratch) {
    for (const name of readdirSync(directory)) rmSync(join(directory, name));
    rmdirSync(directory);
  }
});

/** What a recording client sees: every statement, in order, per connection. */
function fakePool(options: { applied?: Record<string, string>; failOn?: RegExp } = {}) {
  const log: string[] = [];
  const applied = new Map(Object.entries(options.applied ?? {}));
  let open = 0;
  const pool: MigrationPool = {
    async connect() {
      open += 1;
      return {
        async query(text: string, params?: unknown[]) {
          log.push(text.trim().replace(/\s+/g, ' ').slice(0, 90));
          if (options.failOn?.test(text)) throw new Error('boom from the database');
          if (/FROM\s+\S*schema_migration/i.test(text)) {
            return { rows: [...applied].map(([id, checksum]) => ({ id, checksum })) };
          }
          if (/INSERT INTO\s+\S*schema_migration/i.test(text)) applied.set(String(params![0]), String(params![1]));
          return { rows: [] };
        },
        release() {
          open -= 1;
          log.push('RELEASE');
        },
      };
    },
  };
  return { pool, log, applied, open: () => open };
}

describe('loadMigrations', () => {
  it('reads numbered .sql files in numeric order and ignores everything else', () => {
    const directory = directoryWith({
      '010_second.sql': 'SELECT 2;',
      '000_baseline.sql': 'SELECT 1;',
      '002_middle.sql': 'SELECT 3;',
      'README.md': '# not a migration',
    });
    expect(loadMigrations(directory).map((m) => m.id)).toEqual(['000_baseline', '002_middle', '010_second']);
  });

  it('checksums the file text; CRLF and LF checkouts of the same file agree', () => {
    const lf = directoryWith({ '000_a.sql': 'SELECT 1;\nSELECT 2;\n' });
    const crlf = directoryWith({ '000_a.sql': 'SELECT 1;\r\nSELECT 2;\r\n' });
    const expected = createHash('sha256').update('SELECT 1;\nSELECT 2;\n').digest('hex');
    expect(loadMigrations(lf)[0]!.checksum).toBe(expected);
    expect(loadMigrations(crlf)[0]!.checksum).toBe(expected);
  });

  it('fails with the file name on a .sql file that is not NNN_name.sql', () => {
    expect(() => loadMigrations(directoryWith({ '0_x.sql': 'SELECT 1;' }))).toThrow(/0_x\.sql/);
    expect(() => loadMigrations(directoryWith({ 'add_column.sql': 'SELECT 1;' }))).toThrow(/add_column\.sql/);
    expect(() => loadMigrations(directoryWith({ '001_Bad Name.sql': 'SELECT 1;' }))).toThrow(/001_Bad Name\.sql/);
  });

  it('fails when two files share a number, because their order would be ambiguous', () => {
    const directory = directoryWith({ '001_a.sql': 'SELECT 1;', '001_b.sql': 'SELECT 2;' });
    expect(() => loadMigrations(directory)).toThrow(/001_a\.sql.*001_b\.sql|001_b\.sql.*001_a\.sql/);
  });

  it('fails on an empty or whitespace-only file', () => {
    expect(() => loadMigrations(directoryWith({ '001_empty.sql': ' \n\t\n' }))).toThrow(/001_empty\.sql.*empty/i);
  });

  it('fails on a directory that does not exist, naming it', () => {
    expect(() => loadMigrations(join(tmpdir(), 'bf-migrate-does-not-exist'))).toThrow(/bf-migrate-does-not-exist/);
  });

  it('ships a 000_baseline.sql', () => {
    expect(loadMigrations(join(__dirname, '..', 'migrations')).map((m) => m.id)[0]).toBe('000_baseline');
  });
});

describe('renderMigration', () => {
  const s = schemas('t');
  it('substitutes {{app}}, {{results}} and {{serving}} with the quoted schema names, every occurrence', () => {
    const text = renderMigration('A {{app}}.x B {{results}}.y C {{serving}}.z D {{app}}.w', s, '001_x');
    expect(text).toBe('A "t_app".x B "t_res".y C "t_srv".z D "t_app".w');
  });

  it('rejects a placeholder it does not know instead of sending it to the database', () => {
    expect(() => renderMigration('SELECT {{apps}}.x', s, '001_x')).toThrow(/001_x.*\{\{apps\}\}/);
    expect(() => renderMigration('SELECT {{products_base}}', s, '001_x')).toThrow(/\{\{products_base\}\}/);
  });
});

describe('runMigrations (recording client)', () => {
  const s = schemas('fake');

  it('takes the advisory lock first, applies each file in its own transaction, then unlocks and releases', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT {{app}};', '001_b.sql': 'SELECT {{results}};' });
    const { pool, log, applied, open } = fakePool();
    const result = await runMigrations(pool, { directory, schemas: s });
    expect(result.applied).toEqual(['000_a', '001_b']);
    expect([...applied.keys()]).toEqual(['000_a', '001_b']);
    expect(log[0]).toMatch(/pg_advisory_lock\(hashtextextended/);
    expect(log.filter((line) => line === 'BEGIN')).toHaveLength(2);
    expect(log.filter((line) => line === 'COMMIT')).toHaveLength(2);
    expect(log.some((line) => line.includes('SELECT "fake_app"'))).toBe(true);
    expect(log.some((line) => line.includes('SELECT "fake_res"'))).toBe(true);
    const unlock = log.findIndex((line) => /pg_advisory_unlock/.test(line));
    expect(unlock).toBeGreaterThan(log.lastIndexOf('COMMIT'));
    expect(log[log.length - 1]).toBe('RELEASE');
    expect(open()).toBe(0);
  });

  it('does nothing the second time: applied files with the same checksum are skipped', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT 1;' });
    const first = fakePool();
    await runMigrations(first.pool, { directory, schemas: s });
    const second = fakePool({ applied: Object.fromEntries(first.applied) });
    const result = await runMigrations(second.pool, { directory, schemas: s });
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual(['000_a']);
    expect(second.log).not.toContain('BEGIN');
  });

  it('fails startup, before applying anything, when an applied file changed, naming the file', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT 1;', '001_new.sql': 'SELECT 2;' });
    const { pool, log, open } = fakePool({ applied: { '000_a': 'not-the-current-checksum' } });
    const error = await runMigrations(pool, { directory, schemas: s }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(/000_a\.sql/);
    expect((error as Error).message).toMatch(/changed after it was applied/i);
    expect(log).not.toContain('BEGIN');
    expect(log.some((line) => /pg_advisory_unlock/.test(line))).toBe(true);
    expect(open()).toBe(0);
  });

  it('rolls back, names the failing file, does not record it, and still unlocks and releases', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT 1;', '001_bad.sql': 'SELECT explode();' });
    const { pool, log, applied, open } = fakePool({ failOn: /explode/ });
    const error = await runMigrations(pool, { directory, schemas: s }).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/001_bad\.sql.*boom from the database/s);
    expect(log).toContain('ROLLBACK');
    expect([...applied.keys()]).toEqual(['000_a']);
    expect(log.some((line) => /pg_advisory_unlock/.test(line))).toBe(true);
    expect(open()).toBe(0);
  });

  it('tolerates an applied id that has no file here: a newer deployment ran it and this one ignores its additions', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT 1;' });
    const checksum = createHash('sha256').update('SELECT 1;').digest('hex');
    const { pool } = fakePool({ applied: { '000_a': checksum, '099_from_the_future': 'x' } });
    const result = await runMigrations(pool, { directory, schemas: s });
    expect(result.applied).toEqual([]);
  });

  it('applies a new file whose number is below the highest applied one (two branches merged out of order)', async () => {
    const directory = directoryWith({
      '001_a.sql': 'SELECT 1;',
      '002_late.sql': 'SELECT 2;',
      '003_c.sql': 'SELECT 3;',
    });
    const sum = (text: string) => createHash('sha256').update(text).digest('hex');
    const { pool } = fakePool({ applied: { '001_a': sum('SELECT 1;'), '003_c': sum('SELECT 3;') } });
    expect((await runMigrations(pool, { directory, schemas: s })).applied).toEqual(['002_late']);
  });

  it('does not apply a file with an unknown placeholder, and opens no transaction for it', async () => {
    const directory = directoryWith({ '000_a.sql': 'SELECT {{nope}};' });
    const { pool, log } = fakePool();
    await expect(runMigrations(pool, { directory, schemas: s })).rejects.toThrow(/\{\{nope\}\}/);
    expect(log).not.toContain('BEGIN');
  });
});

describe('start-up wiring', () => {
  it('registers one migration step, so it runs before every setup*Routes (runRegistry order)', () => {
    expect(migrationSteps.map((step) => step.name)).toEqual(['migrations']);
  });

  it('runs in production and when the dev entry opts in (fixture mode), and not in plain development (no database there)', () => {
    expect(shouldRunMigrations({ NODE_ENV: 'production' })).toBe(true);
    expect(shouldRunMigrations({})).toBe(true);
    expect(shouldRunMigrations({ NODE_ENV: 'development', BRICKFILL_MIGRATE_ON_START: '1' })).toBe(true);
    expect(shouldRunMigrations({ NODE_ENV: 'development' })).toBe(false);
    expect(shouldRunMigrations({ NODE_ENV: 'production', BRICKFILL_MIGRATE_ON_START: '1' })).toBe(true);
  });

  it('fixture mode opts in before the registry runs, so NODE_ENV=development + fixtures migrates', () => {
    const entry = readFileSync(join(__dirname, '..', 'dev', 'entry.ts'), 'utf8');
    expect(entry).toMatch(/process\.env\.BRICKFILL_MIGRATE_ON_START = '1'/);
    expect(entry.indexOf('BRICKFILL_MIGRATE_ON_START')).toBeLessThan(entry.indexOf('setupFixtureMode('));
  });

  it('the step is skipped, without touching the pool, in plain development', async () => {
    const step = migrationStep({ NODE_ENV: 'development' });
    let touched = false;
    const appkit = {
      lakebase: {
        pool: {
          connect: () => {
            touched = true;
            throw new Error('must not connect');
          },
        },
      },
    };
    await step.run({ appkit, manualEvidenceRoot: undefined } as never);
    expect(touched).toBe(false);
  });
});

/** 000_baseline is the SQL of the six former ddl() blocks, verbatim: compared as text, whitespace-normalized. */
describe('000_baseline.sql', () => {
  const normalize = (text: string) =>
    text
      .replace(/--[^\n]*/g, '')
      .replace(/\s+/g, ' ')
      .replace(/ ?; ?/g, ';')
      .trim();
  const baseline = normalize(readFileSync(join(__dirname, '..', 'migrations', '000_baseline.sql'), 'utf8'));
  const routes = join(__dirname, '..', 'routes');
  const files = readdirSync(routes).filter((name) => /-routes\.ts$/.test(name));

  it('contains every statement of every route file ddl(), with {{app}} for the former ${S}', () => {
    let statements = 0;
    for (const file of files) {
      const source = readFileSync(join(routes, file), 'utf8');
      const block = source.match(/const ddl = \(S: string\) => \[\n([\s\S]*?)\n\];/)?.[1];
      if (!block) continue;
      for (const match of `${block}\n`.matchAll(/`([\s\S]*?)`,\n/g)) {
        const statement = normalize(
          match[1]!.replace(/\$\{S\}/g, '{{app}}').replace(/\$\{MAX_INSTRUCTIONS_LENGTH\}/g, '4000')
        );
        expect(baseline, `${file}: ${statement.slice(0, 60)}`).toContain(statement);
        statements += 1;
      }
    }
    expect(statements).toBeGreaterThanOrEqual(25);
  });

  it('has the six blocks the registry creates today', () => {
    const owners = files.filter((name) => /const ddl = \(S: string\)/.test(readFileSync(join(routes, name), 'utf8')));
    expect(owners).toHaveLength(6);
  });

  it('leaves the route files own ddl() calls untouched (idempotent, removed in a later cleanup)', () => {
    for (const file of files) {
      const source = readFileSync(join(routes, file), 'utf8');
      if (/const ddl = \(S: string\)/.test(source)) expect(source, file).toMatch(/for \(const statement of ddl\(S\)\)/);
    }
  });
});

/** Against a real Postgres when BRICKFILL_TEST_PG=1 with discrete BRICKFILL_TEST_PG_* settings (never a URL). */
const enabled = process.env.BRICKFILL_TEST_PG === '1';
describe.skipIf(!enabled)('runMigrations on Postgres', () => {
  const tag = `bfm_${randomBytes(4).toString('hex')}`;
  const s = schemas(tag);
  const baselineDirectory = join(__dirname, '..', 'migrations');
  // every migration of the release, in order: later tasks add files here (040_events, ...)
  const allIds = () => loadMigrations(baselineDirectory).map((migration) => migration.id);
  const open = () =>
    new pg.Pool({
      host: process.env.BRICKFILL_TEST_PG_HOST ?? '127.0.0.1',
      port: Number(process.env.BRICKFILL_TEST_PG_PORT ?? 5432),
      database: process.env.BRICKFILL_TEST_PG_DATABASE,
      user: process.env.BRICKFILL_TEST_PG_USER,
      password: process.env.BRICKFILL_TEST_PG_PASSWORD,
      max: 4,
    });
  let pool: pg.Pool;
  const tables = async () =>
    (
      await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`, [
        s.app.name,
      ])
    ).rows.map((row: { table_name: string }) => row.table_name);

  beforeAll(() => {
    pool = open();
  });
  afterAll(async () => {
    for (const schema of [s.app, s.results, s.serving]) await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    await pool.end();
  });

  it('applies 000_baseline on an empty database and records its checksum', async () => {
    const result = await runMigrations(pool, { directory: baselineDirectory, schemas: s });
    expect(result.applied).toEqual(allIds());
    expect(await tables()).toEqual(
      expect.arrayContaining([
        'agent_instruction_version',
        'app_settings',
        'attribute_evidence',
        'attribute_override',
        'attribute_requirement_override',
        'audit_event',
        'category_settings',
        'category_template',
        'enrichment_request',
        'product_review',
        'schema_migration',
        'settings_event',
      ])
    );
    const rows = (await pool.query(`SELECT id, checksum FROM ${s.app.sql}.schema_migration`)).rows;
    expect(rows).toHaveLength(allIds().length);
    expect(rows).toContainEqual({ id: '000_baseline', checksum: loadMigrations(baselineDirectory)[0]!.checksum });
  });

  it('is a no-op the second time', async () => {
    const before = (await pool.query(`SELECT id, applied_at FROM ${s.app.sql}.schema_migration`)).rows;
    const result = await runMigrations(pool, { directory: baselineDirectory, schemas: s });
    expect(result.applied).toEqual([]);
    expect((await pool.query(`SELECT id, applied_at FROM ${s.app.sql}.schema_migration`)).rows).toEqual(before);
  });

  it('converges an existing database (tables made by the old start-up DDL, no migration table yet) with data kept', async () => {
    await pool.query(`INSERT INTO ${s.app.sql}.product_review (product_ean, updated_by) VALUES ('1', 'someone')`);
    await pool.query(`DROP TABLE ${s.app.sql}.schema_migration`);
    const result = await runMigrations(pool, { directory: baselineDirectory, schemas: s });
    expect(result.applied).toEqual(allIds());
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${s.app.sql}.product_review`)).rows[0].n).toBe(1);
  });

  it('two concurrent starts (two pools) both succeed and the file is applied once', async () => {
    const concurrentTag = `${tag}c`;
    const cs = schemas(concurrentTag);
    const other = open();
    try {
      const results = await Promise.all([
        runMigrations(pool, { directory: baselineDirectory, schemas: cs }),
        runMigrations(other, { directory: baselineDirectory, schemas: cs }),
      ]);
      expect(results.flatMap((result) => result.applied)).toEqual(allIds());
      const rows = (await pool.query(`SELECT id FROM ${cs.app.sql}.schema_migration`)).rows;
      expect(rows).toHaveLength(allIds().length);
    } finally {
      await other.end();
      for (const schema of [cs.app, cs.results, cs.serving])
        await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    }
  });

  it('fails with a clear error when an applied file was modified, and leaves the schema alone', async () => {
    const directory = directoryWith({ '000_a.sql': 'CREATE TABLE IF NOT EXISTS {{app}}.t1 (id INT);' });
    const own = schemas(`${tag}m`);
    try {
      await runMigrations(pool, { directory, schemas: own });
      writeFileSync(join(directory, '000_a.sql'), 'CREATE TABLE IF NOT EXISTS {{app}}.t1 (id BIGINT);');
      await expect(runMigrations(pool, { directory, schemas: own })).rejects.toThrow(
        /000_a\.sql.*changed after it was applied/is
      );
    } finally {
      for (const schema of [own.app, own.results, own.serving])
        await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    }
  });

  it('rolls a failing file back completely (no half-applied table) and releases the lock for the next start', async () => {
    const own = schemas(`${tag}r`);
    const directory = directoryWith({
      '000_bad.sql': 'CREATE TABLE {{app}}.half (id INT); SELECT 1/0;',
    });
    try {
      await expect(runMigrations(pool, { directory, schemas: own })).rejects.toThrow(/000_bad\.sql/);
      const exists = await pool.query(`SELECT to_regclass($1) AS t`, [`${own.app.sql}.half`]);
      expect(exists.rows[0].t).toBeNull();
      writeFileSync(join(directory, '000_bad.sql'), 'CREATE TABLE {{app}}.half (id INT);');
      // the lock was released: the next start gets it (a held lock would hang, so this has a deadline)
      const result = await Promise.race([
        runMigrations(pool, { directory, schemas: own }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('lock still held')), 5000)),
      ]);
      expect(result.applied).toEqual(['000_bad']);
    } finally {
      for (const schema of [own.app, own.results, own.serving])
        await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    }
  });

  it('runs on top of the fixture seed (what NODE_ENV=development with BRICKFILL_FIXTURE=1 does) and keeps its rows', async () => {
    const own = schemas(`${tag}f`);
    try {
      await seedFixture(pool, { schemas: own, profile: 'full', reset: false });
      const count = async () =>
        (await pool.query(`SELECT count(*)::int AS n FROM ${own.app.sql}.product_review`)).rows[0].n as number;
      const before = await count();
      expect(before).toBeGreaterThan(0);
      expect((await runMigrations(pool, { directory: baselineDirectory, schemas: own })).applied).toEqual(allIds());
      expect(await count()).toBe(before);
    } finally {
      for (const schema of [own.app, own.results, own.serving])
        await pool.query(`DROP SCHEMA IF EXISTS ${schema.sql} CASCADE`);
    }
  });

  it('survives 000_baseline having been applied by the old DDL first: every route ddl statement still runs afterwards', async () => {
    // idempotence both ways: after the migration, re-running the baseline text directly is harmless
    const text = renderMigration(readFileSync(join(baselineDirectory, '000_baseline.sql'), 'utf8'), s, '000_baseline');
    await pool.query(text);
    await pool.query(text);
  });
});
