import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAppSchema, type PostgresSchema } from '../app-config';
import { readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import type { RegistryStep } from '../routes/registry';

/**
 * The schema migration runner: numbered files `server/migrations/NNN_name.sql`, applied in order, each in its own
 * transaction, under one advisory lock so concurrent starts of the app (a rolling deploy, two instances) take turns
 * instead of racing on DDL. What was applied is recorded with the file's checksum in `<app schema>.schema_migration`;
 * an applied file that changed fails the start. See server/migrations/README.md for how to write one.
 */

export interface MigrationClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}

/** What `pg.Pool` (and AppKit's `lakebase.pool`) offers: a client that stays on one connection until released. */
export interface MigrationPool {
  connect(): Promise<MigrationClient>;
}

export interface MigrationSchemas {
  app: PostgresSchema;
  results: PostgresSchema;
  serving: PostgresSchema;
}

export interface Migration {
  /** The file name without `.sql`: the primary key of schema_migration. */
  id: string;
  file: string;
  /** The file text as written, with `{{app}}`-style placeholders. */
  template: string;
  /** SHA-256 of the template (line endings normalized), so a schema rename or a CRLF checkout never changes it. */
  checksum: string;
}

export interface MigrationReport {
  applied: string[];
  skipped: string[];
}

/** A migration that cannot be loaded, was changed after being applied, or failed. Always names the file. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

const FILE_NAME = /^(\d{3})_[a-z0-9_]+\.sql$/;
const PLACEHOLDER = /\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g;

/** The numbered `.sql` files of a directory in numeric order; anything else in it (README.md) is ignored. */
export function loadMigrations(directory: string): Migration[] {
  let entries: string[];
  try {
    entries = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    throw new MigrationError(`Cannot read the migrations directory ${directory}: ${(error as Error).message}`);
  }
  const byNumber = new Map<string, string>();
  const migrations: Migration[] = [];
  for (const file of entries.filter((name) => name.endsWith('.sql')).sort()) {
    const match = FILE_NAME.exec(file);
    if (!match) {
      throw new MigrationError(
        `Migration file ${file} is not named NNN_name.sql (three digits, then lowercase letters, digits or underscores)`
      );
    }
    const clash = byNumber.get(match[1]!);
    if (clash) {
      throw new MigrationError(
        `Migrations ${clash} and ${file} share the number ${match[1]}: their order is ambiguous`
      );
    }
    byNumber.set(match[1]!, file);
    const template = readFileSync(join(directory, file), 'utf8').replace(/\r\n/g, '\n');
    if (!template.trim()) throw new MigrationError(`Migration file ${file} is empty`);
    migrations.push({
      id: file.slice(0, -'.sql'.length),
      file,
      template,
      checksum: createHash('sha256').update(template).digest('hex'),
    });
  }
  return migrations;
}

/** Fills `{{app}}`, `{{results}}` and `{{serving}}` (the placeholders of the query files) with the quoted schemas. */
export function renderMigration(template: string, schemas: MigrationSchemas, id: string): string {
  const text = template
    .replace(/\{\{app\}\}/g, schemas.app.sql)
    .replace(/\{\{results\}\}/g, schemas.results.sql)
    .replace(/\{\{serving\}\}/g, schemas.serving.sql);
  const unknown = text.match(PLACEHOLDER);
  if (unknown) {
    throw new MigrationError(
      `Migration ${id}.sql uses ${unknown[0]}, which is not a placeholder (use {{app}}, {{results}} or {{serving}})`
    );
  }
  return text;
}

export interface RunOptions {
  directory: string;
  schemas: MigrationSchemas;
  log?: (message: string) => void;
}

/**
 * Applies the migrations that are not recorded yet. Holds a session advisory lock (keyed by the app schema) for the
 * whole run, so a second start waits for the first and then finds nothing to do. Checksums of everything already
 * applied are verified before the first new file runs. Applied ids with no file here are left alone: a newer version
 * added them, and rolling back means deploying the previous version, which ignores additive changes.
 */
export async function runMigrations(pool: MigrationPool, options: RunOptions): Promise<MigrationReport> {
  const { directory, schemas, log = () => undefined } = options;
  const migrations = loadMigrations(directory);
  // render everything first: a typo in a placeholder fails before any lock or transaction
  const rendered = new Map(
    migrations.map((migration) => [migration.id, renderMigration(migration.template, schemas, migration.id)])
  );
  const table = `${schemas.app.sql}.schema_migration`;
  const lockKey = `${schemas.app.name}.migrate`;
  const client = await pool.connect();
  const report: MigrationReport = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${schemas.app.sql}`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${table} (
           id TEXT PRIMARY KEY,
           checksum TEXT NOT NULL,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`
      );
      const recorded = new Map(
        (await client.query(`SELECT id, checksum FROM ${table}`)).rows.map((row) => [
          String(row.id),
          String(row.checksum),
        ])
      );
      for (const migration of migrations) {
        const before = recorded.get(migration.id);
        if (before !== undefined && before !== migration.checksum) {
          throw new MigrationError(
            `Migration ${migration.file} changed after it was applied (recorded checksum ${before.slice(0, 12)}, ` +
              `file checksum ${migration.checksum.slice(0, 12)}). Applied migrations are immutable: restore the file ` +
              'and put the change in a new numbered migration.'
          );
        }
      }
      for (const migration of migrations) {
        if (recorded.has(migration.id)) {
          report.skipped.push(migration.id);
          continue;
        }
        await client.query('BEGIN');
        try {
          await client.query(rendered.get(migration.id)!);
          await client.query(`INSERT INTO ${table} (id, checksum) VALUES ($1, $2)`, [migration.id, migration.checksum]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw new MigrationError(
            `Migration ${migration.file} failed and was rolled back: ${(error as Error).message}`
          );
        }
        report.applied.push(migration.id);
        log(`applied ${migration.id}`);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
  return report;
}

/** Set by the dev entry once it has a local database (fixture mode); the production bundle never names that mode. */
export const MIGRATE_ON_START = 'BRICKFILL_MIGRATE_ON_START';

/**
 * Production migrates. Plain `NODE_ENV=development` has no database at all (server/dev/main.ts), so it skips, as the
 * route files' own DDL did; fixture mode opts in with {@link MIGRATE_ON_START} before the registry runs.
 */
export function shouldRunMigrations(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== 'development' || env[MIGRATE_ON_START] === '1';
}

const quoted = (sql: string): PostgresSchema => ({ name: sql.slice(1, -1), sql });

/** The registry step that runs the migrations before any route is registered. */
export function migrationStep(env: NodeJS.ProcessEnv = process.env): RegistryStep {
  return {
    name: 'migrations',
    async run({ appkit }) {
      if (!shouldRunMigrations(env)) return;
      const lakebase = appkit.lakebase as unknown as { pool: MigrationPool };
      const report = await runMigrations(lakebase.pool, {
        directory: join(process.cwd(), 'server', 'migrations'),
        schemas: {
          app: readAppSchema(env),
          results: quoted(readResultsSchema(env)),
          serving: quoted(readLakebaseSchema(env)),
        },
        log: (message) => console.log(`[migrate] ${message}`),
      });
      console.log(`[migrate] ${report.applied.length} applied, ${report.skipped.length} already applied`);
    },
  };
}
