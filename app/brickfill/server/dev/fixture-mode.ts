import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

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
  /** Interface the HTTP server binds to: always loopback, because X-Dev-User is an authentication bypass. */
  serverHost: '127.0.0.1';
  /** `no-signals` is the dataset of a retailer whose adapter has no `v_product_signals`. */
  profile: FixtureProfile;
  /** Drop and re-seed the three schemas at start (BRICKFILL_FIXTURE_RESET=1). */
  reset: boolean;
}

export function isFixtureMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRICKFILL_FIXTURE === '1' && env.NODE_ENV === 'development';
}

/** The 16 bytes of an IPv6 literal in any textual form (compressed, zero-padded, with an embedded IPv4), or null. */
function ipv6Bytes(address: string): number[] | null {
  if (net.isIP(address) !== 6) return null;
  let text = address.toLowerCase();
  const tail = text.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    if (net.isIP(tail[1]!) !== 4) return null;
    const [a, b, c, d] = tail[1]!.split('.').map(Number) as [number, number, number, number];
    text = text.slice(0, -tail[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]);
}

/**
 * True for 127.0.0.0/8, ::1 and ::ffff:127.x.x.x in any textual form, and for the name `localhost` (whose answers
 * {@link resolveFixtureHost} checks). Shorthand and obfuscated forms (127.1, 0x7f.0.0.1, 2130706433), zone ids,
 * trailing dots and every other name are not loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare.toLowerCase() === 'localhost') return true;
  if (net.isIP(bare) === 4) return bare.startsWith('127.');
  const bytes = ipv6Bytes(bare);
  if (!bytes) return false;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((byte) => byte === 0);
  if (zeros(0, 15) && bytes[15] === 1) return true;
  return zeros(0, 10) && bytes[10] === 255 && bytes[11] === 255 && bytes[12] === 127;
}

function value(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  return raw ? raw : fallback;
}

function port(env: NodeJS.ProcessEnv): number {
  const raw = value(env, 'BRICKFILL_FIXTURE_PG_PORT', '54329');
  // canonical decimal only (no sign, leading zero, exponent or hex), and not a privileged port
  const parsed = /^[1-9]\d{3,4}$/.test(raw) ? Number(raw) : NaN;
  if (!(parsed >= 1024 && parsed <= 65535)) {
    throw new Error(`BRICKFILL_FIXTURE_PG_PORT is not a port number from 1024 to 65535: ${raw}`);
  }
  return parsed;
}

/**
 * The fixture settings, or undefined outside fixture mode. Throws on a database that is not on loopback: the seed
 * drops and rewrites schemas, so it must never be pointed at a shared or production database by a typo.
 */
export function fixtureConfig(env: NodeJS.ProcessEnv = process.env): FixtureConfig | undefined {
  if (!isFixtureMode(env)) return undefined;
  const host = value(env, 'BRICKFILL_FIXTURE_PG_HOST', '127.0.0.1');
  if (!isLoopbackHost(host)) {
    throw new Error(
      `BRICKFILL_FIXTURE_PG_HOST must be a loopback address (127.0.0.0/8, ::1 or localhost), got: ${host}`
    );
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
    serverHost: '127.0.0.1',
    profile,
    reset: env.BRICKFILL_FIXTURE_RESET === '1',
  };
}

type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

/**
 * Resolves the name `localhost` once, requires every answer to be loopback and connects to that address, so the name
 * cannot later point somewhere else. An IP literal (already checked) is returned unchanged.
 */
export async function resolveFixtureHost(
  config: FixtureConfig,
  lookup: Lookup = (host) => dnsLookup(host, { all: true })
): Promise<FixtureConfig> {
  if (config.pool.host.toLowerCase() !== 'localhost') return config;
  let answers: { address: string }[];
  try {
    answers = await lookup('localhost');
  } catch (error) {
    throw new Error(
      `Cannot resolve localhost for the fixture database: ${error instanceof Error ? error.message : error}`
    );
  }
  if (
    !answers.length ||
    !answers.every((answer) => isLoopbackHost(answer.address) && !/^localhost$/i.test(answer.address))
  ) {
    throw new Error(
      `localhost must resolve to loopback addresses only, got: ${answers.map((a) => a.address).join(', ') || 'nothing'}`
    );
  }
  return { ...config, pool: { ...config.pool, host: answers[0]!.address } };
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
