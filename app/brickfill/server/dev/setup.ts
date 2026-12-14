// `pg` is not declared in package.json: it is installed as a dependency of @databricks/appkit. This file and the Postgres
// tests are its only users, and pg-dependency.test.ts fails with an explanation if it ever stops resolving.
import pg from 'pg';
import { readAppSchema } from '../app-config';
import { readLakebaseSchema, readResultsSchema } from '../lakebase-queries';
import { setupDevRoutes } from './dev-users';
import type { FixtureConfig } from './fixture-mode';
import { seedFixture } from './seed';
import type { LayerReport, SeedContext } from './seed/layers';

interface AppKitForFixture {
  server: { extend(fn: (app: never) => void): void };
}

function schemas(env: NodeJS.ProcessEnv): SeedContext['schemas'] {
  const quoted = (sql: string) => ({ name: sql.slice(1, -1), sql });
  return { app: readAppSchema(env), results: quoted(readResultsSchema(env)), serving: quoted(readLakebaseSchema(env)) };
}

const describeReport = (report: LayerReport[]) =>
  report
    .map((layer) =>
      layer.status === 'skipped'
        ? `${layer.id}: skipped (${layer.reason === 'MISSING' ? `waiting for ${layer.missing.join(', ')}` : 'profile'})`
        : `${layer.id}: ${layer.status}`
    )
    .join('; ');

async function seedOnce(config: FixtureConfig, env: NodeJS.ProcessEnv, reset: boolean): Promise<LayerReport[]> {
  const pool = new pg.Pool({ ...config.pool, ssl: false, max: 2 });
  try {
    return await seedFixture(pool, { schemas: schemas(env), profile: config.profile, reset });
  } finally {
    await pool.end();
  }
}

/**
 * The second seed pass of a start: the schema migrations have just created the tables the extension layers (team,
 * workflow, ...) write to, so they apply now instead of on the next start. Layers already recorded are left alone.
 */
export async function seedAfterMigrations(
  config: FixtureConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<LayerReport[]> {
  const report = await seedOnce(config, env, false);
  console.log(`[fixture] seed after migrations: ${describeReport(report)}`);
  return report;
}

/**
 * Fixture mode start-up, called by server.ts before any route exists: seeds the local Postgres (idempotent, layered)
 * and installs the dev identity switch and GET /api/me. Throws on a database that cannot be reached, with the way
 * to start it.
 */
export async function setupFixtureMode(
  appkit: AppKitForFixture,
  config: FixtureConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<LayerReport[]> {
  const pool = new pg.Pool({ ...config.pool, ssl: false, max: 2 });
  try {
    const report = await seedFixture(pool, { schemas: schemas(env), profile: config.profile, reset: config.reset });
    console.log(`[fixture] seed: ${describeReport(report)}`);
    console.log('[fixture] switch user per request with the X-Dev-User header: reviewer, requester or admin');
    setupDevRoutes(appkit as never, env);
    return report;
  } catch (error) {
    if ((error as { code?: string }).code === 'ECONNREFUSED') {
      throw new Error(
        `Fixture mode needs Postgres at ${config.pool.host}:${config.pool.port}. Start it with: docker compose -f docker-compose.dev.yml up -d`
      );
    }
    throw error;
  } finally {
    await pool.end();
  }
}
