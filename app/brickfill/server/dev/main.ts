import { startServer } from '../app';
import { registerDevCsp } from './csp';
import { fixtureStartOptions } from './entry';
import { applyFixtureEnv, fixtureConfig, resolveFixtureHost } from './fixture-mode';

/**
 * Entry of `npm run dev`. With BRICKFILL_FIXTURE=1 (development only) the app runs offline against a local Postgres;
 * without it this is the plain development server. It is run by tsx and never built: the production build starts
 * from server/server.ts and cannot reach anything under server/dev.
 */
async function main() {
  if (process.env.BRICKFILL_FIXTURE === '1' && process.env.NODE_ENV !== 'development') {
    console.warn('BRICKFILL_FIXTURE is ignored unless NODE_ENV=development.');
  }
  await registerDevCsp();
  const config = fixtureConfig();
  if (!config) {
    await startServer();
    return;
  }
  applyFixtureEnv();
  await startServer(fixtureStartOptions(await resolveFixtureHost(config)));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
