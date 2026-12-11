import type { Application, NextFunction, Request, Response } from 'express';

/**
 * Identity in fixture mode. There is no Apps proxy locally, so the person behind a request comes from the
 * `X-Dev-User` header (an alias or an e-mail of one of the three fixture users), which this middleware turns into
 * the x-forwarded-email / x-forwarded-user headers the proxy would have set. Everything downstream, `reviewer()` in
 * identity.ts included, then works unchanged and sees a different person per request: that is how roles are tested.
 *
 * The role table below mirrors design 4.2 for the dev server only; the production capability code (BE-4) is the
 * source of truth and replaces `/api/me` here by registering its own route.
 */
export type Role = 'REVIEWER' | 'REQUESTER' | 'RULES_EDITOR' | 'ADMIN';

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

const READ = ['catalog.read', 'audit.read', 'runs.read'];
const BY_ROLE: Record<Role, string[]> = {
  REVIEWER: [...READ, 'review.act', 'review.decide'],
  REQUESTER: [...READ, 'enrich.request'],
  RULES_EDITOR: [...READ, 'rules.edit'],
  ADMIN: [
    ...READ,
    'review.act',
    'review.decide',
    'review.batch',
    'enrich.request',
    'rules.edit',
    'team.manage',
    'budget.manage',
    'audit.export',
    'enrich.cancel.any',
  ],
};

/** Capabilities of a set of roles (design 4.2). `review.batch` also needs `batch.enabled` for reviewers. */
export function capabilitiesFor(roles: readonly string[], options: { batchEnabled?: boolean } = {}): string[] {
  const capabilities = new Set<string>();
  for (const role of roles) for (const capability of BY_ROLE[role as Role] ?? []) capabilities.add(capability);
  if (options.batchEnabled && roles.includes('REVIEWER')) capabilities.add('review.batch');
  return [...capabilities];
}

export interface Me {
  email: string;
  roles: Role[];
  capabilities: string[];
  limits: { dailyProducts: number | null; usedToday: number };
  budget: { monthly: number | null; used: number; alertPercent: number; alert: boolean };
}

const MONTHLY_BUDGET = 2000;
const MONTHLY_USED = 1240;
const ALERT_PERCENT = 80;

export function meResponse(user: DevUser, options: { batchEnabled?: boolean } = {}): Me {
  return {
    email: user.email,
    roles: user.roles,
    capabilities: capabilitiesFor(user.roles, options),
    limits: { dailyProducts: user.dailyProductLimit, usedToday: user.usedToday },
    budget: {
      monthly: MONTHLY_BUDGET,
      used: MONTHLY_USED,
      alertPercent: ALERT_PERCENT,
      alert: MONTHLY_USED >= (MONTHLY_BUDGET * ALERT_PERCENT) / 100,
    },
  };
}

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

interface AppKitWithServer {
  server: { extend(fn: (app: Application) => void): void };
}

/** Registers the identity switch and GET /api/me (fixture mode only; before every other route). */
export function setupDevRoutes(appkit: AppKitWithServer, env: NodeJS.ProcessEnv = process.env) {
  appkit.server.extend((app) => {
    app.use(devIdentityMiddleware(env));
    app.get('/api/me', (req, res) => {
      const resolved = resolveDevUser(req.headers['x-forwarded-email'], env);
      res.json(meResponse('user' in resolved ? resolved.user : DEV_USERS[0]!));
    });
  });
}
