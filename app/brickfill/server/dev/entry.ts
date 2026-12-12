import type { StartOptions } from '../app';
import { fixtureWorkspaceClient, type FixtureConfig } from './fixture-mode';
import { migrationStep } from '../db/migrate';
import { seedAfterMigrations, setupFixtureMode } from './setup';

/**
 * What fixture mode changes about the app, as the options of `startServer`: the offline workspace client, a password
 * pool for the local Postgres, the HTTP server bound to loopback only (X-Dev-User is an authentication bypass, so
 * nothing else on the network may reach it), and the seed plus the dev identity before any route exists.
 */
export function fixtureStartOptions(config: FixtureConfig, env: NodeJS.ProcessEnv = process.env): StartOptions {
  return {
    client: fixtureWorkspaceClient(),
    host: config.serverHost,
    lakebase: { pool: config.pool },
    beforeRoutes: async (appkit) => {
      // there is a database now: the registry's migration step runs (it skips in plain development)
      process.env.BRICKFILL_MIGRATE_ON_START = '1';
      await setupFixtureMode(appkit as never, config, env);
      // the extension layers (team, workflow, ...) need the migrated tables: migrate now, then seed them in this start
      await migrationStep(env).run({ appkit, manualEvidenceRoot: undefined } as never);
      await seedAfterMigrations(config, env);
    },
  };
}
