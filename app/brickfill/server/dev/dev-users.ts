import type { Application, NextFunction, Request, Response } from 'express';
import { overrideLimiterKey } from '../security/rate-limit';

/**
 * Identity in fixture mode. There is no Apps proxy locally, so the person behind a request comes from the
 * `X-Dev-User` header (an alias or an e-mail of one of the three fixture users), which this middleware turns into
 * the x-forwarded-email / x-forwarded-user headers the proxy would have set. Everything downstream, `reviewer()` in
 * identity.ts included, then works unchanged and sees a different person per request: that is how roles are tested.
 *
 * Roles themselves are not decided here any more: the three users are rows of `team_member` (the `team` seed layer),
 * and `GET /api/me` is the production route (server/routes/me-routes.ts), so fixture mode exercises the real roles.
 */
export type { Role } from '../authz';
import type { Role } from '../authz';

export interface DevUser {
  alias: 'reviewer' | 'requester' | 'admin';
  email: string;
  id: string;
  roles: Role[];
  /** null = unlimited. */
  dailyProductLimit: number | null;
  usedToday: number;
}

export const DEV_USERS: readonly DevUser[] = [
  {
    alias: 'reviewer',
    email: 'maria.reviewer@fixture.example',
    id: 'fixture-user-1',
    roles: ['REVIEWER'],
    dailyProductLimit: 50,
    usedToday: 12,
  },
  {
    alias: 'requester',
    email: 'rui.requester@fixture.example',
    id: 'fixture-user-2',
    roles: ['REQUESTER'],
    dailyProductLimit: 20,
    usedToday: 18,
  },
  {
    alias: 'admin',
    email: 'ana.admin@fixture.example',
    id: 'fixture-user-3',
    roles: ['ADMIN'],
    dailyProductLimit: null,
    usedToday: 0,
  },
];

export { capabilitiesFor } from '../authz';

/** The fixture user a header value names (alias or e-mail, case-insensitive), or the default one when absent. */
export function resolveDevUser(
  header: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env
): { user: DevUser } | { error: 'UNKNOWN_DEV_USER' } {
  if (header === undefined) {
    const local = env.LOCAL_REVIEWER_EMAIL?.trim().toLowerCase();
    return { user: DEV_USERS.find((user) => user.email === local) ?? DEV_USERS[0]! };
  }
  if (typeof header !== 'string' || header.length > 254) return { error: 'UNKNOWN_DEV_USER' };
  const wanted = header.trim().toLowerCase();
  const user = DEV_USERS.find((candidate) => candidate.alias === wanted || candidate.email === wanted);
  return user ? { user } : { error: 'UNKNOWN_DEV_USER' };
}

/** Sets the proxy headers from X-Dev-User (always replacing any the client sent: no proxy exists in this mode). */
export function devIdentityMiddleware(env: NodeJS.ProcessEnv = process.env) {
  return (req: Request, res: Response, next: NextFunction) => {
    const resolved = resolveDevUser(req.headers['x-dev-user'], env);
    if ('error' in resolved) {
      res.status(400).json({
        code: resolved.error,
        error: `X-Dev-User must be one of: ${DEV_USERS.map((user) => user.alias).join(', ')}`,
      });
      return;
    }
    req.headers['x-forwarded-email'] = resolved.user.email;
    req.headers['x-forwarded-user'] = resolved.user.id;
    next();
  };
}

/**
 * The rate-limit key in development: the fixture user the X-Dev-User header names, so every user has a bucket of their own
 * (the limiter runs before the identity is read; without this every spec shares the bucket of one address). A missing,
 * unknown or over-long header gives undefined: the limiter then uses the address. Only NODE_ENV exactly 'development'
 * installs it.
 */
export function devLimiterKey(req: Pick<Request, 'header'>): string | undefined {
  const header = req.header('x-dev-user');
  if (header === undefined) return undefined;
  const resolved = resolveDevUser(header);
  return 'user' in resolved ? `dev:${resolved.user.alias}` : undefined;
}

/** Installs {@link devLimiterKey} in development; any other NODE_ENV leaves the limiter as it is. */
export function installDevLimiterKey(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV !== 'development') return false;
  overrideLimiterKey(devLimiterKey);
  return true;
}

interface AppKitWithServer {
  server: { extend(fn: (app: Application) => void): void };
}

/** Registers the identity switch (fixture mode only; before every other route). */
export function setupDevRoutes(appkit: AppKitWithServer, env: NodeJS.ProcessEnv = process.env) {
  installDevLimiterKey(env);
  appkit.server.extend((app) => {
    app.use(devIdentityMiddleware(env));
  });
}
