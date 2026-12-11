/**
 * Offline fixture mode: `BRICKFILL_FIXTURE=1 npm run dev` runs the whole app against a local Postgres seeded with a
 * synthetic catalog, with no Databricks workspace, token or Lakebase instance. Nothing here is reachable in
 * production: the flag counts only when NODE_ENV is "development" (which `npm start` never sets), and the only
 * database it accepts is one on this machine.
 */
export type FixtureProfile = 'full' | 'no-signals';

export interface FixturePool {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslMode: 'disable';
}

export interface FixtureConfig {
  /** Password pool for the Lakebase plugin (native Postgres auth instead of Databricks OAuth). */
  pool: FixturePool;
  /** `no-signals` is the dataset of a retailer whose adapter has no `v_product_signals`. */
  profile: FixtureProfile;
  /** Drop and re-seed the three schemas at start (BRICKFILL_FIXTURE_RESET=1). */
  reset: boolean;
}

export function isFixtureMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRICKFILL_FIXTURE === '1' && env.NODE_ENV === 'development';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function value(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

function port(env: NodeJS.ProcessEnv): number {
  const raw = value(env, 'BRICKFILL_FIXTURE_PG_PORT', '54329');
  const parsed = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(parsed >= 1 && parsed <= 65535)) throw new Error(`BRICKFILL_FIXTURE_PG_PORT is not a port number: ${raw}`);
  return parsed;
}

/**
 * The fixture settings, or undefined outside fixture mode. Throws on a database that is not on loopback: the seed
 * drops and rewrites schemas, so it must never be pointed at a shared or production database by a typo.
 */
export function fixtureConfig(env: NodeJS.ProcessEnv = process.env): FixtureConfig | undefined {
  if (!isFixtureMode(env)) return undefined;
  const host = value(env, 'BRICKFILL_FIXTURE_PG_HOST', '127.0.0.1');
  if (!LOOPBACK.has(host.toLowerCase())) {
    throw new Error(`BRICKFILL_FIXTURE_PG_HOST must be a loopback address (127.0.0.1, localhost or ::1), got: ${host}`);
  }
  const profile = value(env, 'BRICKFILL_FIXTURE_PROFILE', 'full');
  if (profile !== 'full' && profile !== 'no-signals') {
    throw new Error(`BRICKFILL_FIXTURE_PROFILE must be "full" or "no-signals", got: ${profile}`);
  }
  return {
    pool: {
      host: host.replace(/^\[|\]$/g, ''),
      port: port(env),
      database: value(env, 'BRICKFILL_FIXTURE_PG_DATABASE', 'brickfill'),
      user: value(env, 'BRICKFILL_FIXTURE_PG_USER', 'brickfill'),
      password: value(env, 'BRICKFILL_FIXTURE_PG_PASSWORD', 'brickfill'),
      sslMode: 'disable',
    },
    profile,
    reset: env.BRICKFILL_FIXTURE_RESET === '1',
  };
}

/** AppKit asks for a workspace id at start-up; fixture mode answers locally instead of calling a workspace. */
export function applyFixtureEnv(env: NodeJS.ProcessEnv = process.env): void {
  env.DATABRICKS_WORKSPACE_ID ||= 'fixture';
}

/** The workspace client AppKit would build from credentials, replaced by one that never touches the network. */
export function fixtureWorkspaceClient(): unknown {
  return {
    currentUser: { me: async () => ({ id: 'fixture', userName: 'fixture@fixture.example' }) },
    apiClient: {
      request: async () => {
        throw new Error('Databricks is not available in fixture mode');
      },
    },
  };
}
