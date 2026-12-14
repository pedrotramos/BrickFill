import { bootstrapMembers } from '../app-config';
import type { Queryable } from '../lakebase-lock';
import { capabilitiesFor, normalizeRoles, type Capability, type Role } from './capabilities';

/**
 * Who a person is to the app (design 4.2): their roles from `<app schema>.team_member`, or the workspace
 * `default_roles` when they are not a member. Looked up per request and cached in process for 15 s; every write of the
 * team routes calls `invalidate()`, so a change is seen at once by this instance and within 15 s by the others.
 */
export const CACHE_MS = 15_000;
const MAX_CACHED = 2000;
const DEFAULT_ROLES: Role[] = ['REVIEWER', 'REQUESTER'];

export interface Access {
  email: string;
  roles: Role[];
  capabilities: Capability[];
  /** Has a row in team_member (active or not). */
  member: boolean;
  /** False for a deactivated member: no roles at all, not even the defaults. */
  active: boolean;
  /** The member's own daily limit; null = the workspace default applies. */
  dailyProductLimit: number | null;
}

export interface Limits {
  defaultDailyProductLimit: number | null;
  monthlyCreditBudget: number | null;
  alertPercent: number;
  defaultRoles: Role[];
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface Authz {
  access(email: string): Promise<Access>;
  /**
   * The same answer from a fresh role read: the remembered one (a few seconds old) is ignored, so a role granted or
   * taken away is seen at once. For the few places where acting on a stale role is wrong (guarded batch approval and
   * the `/api/me` that decides what its screens show); the rest of the app keeps using `access`.
   */
  accessNow?(email: string): Promise<Access>;
  limits(): Promise<Limits>;
  /** True while nobody can edit rules: no active ADMIN or RULES_EDITOR, and the default roles grant none. */
  rulesEditingClosed(): Promise<boolean>;
  /** The workspace switch of guarded batch approval (`batch.enabled`), for `/api/me`: the screens hide the feature while it is off. */
  batchEnabled?(): boolean;
  /** The same switch read now (not the remembered value): `/api/me` and the batch guard answer from it. */
  batchEnabledNow?(): Promise<boolean>;
  invalidate(): void;
  /** Inserts the members the deployment variables name; never overwrites a row. */
  bootstrap(): Promise<void>;
}

export interface AuthzOptions {
  db: Queryable;
  /** Quoted app schema. */
  schema: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  ttlMs?: number;
  /** `batch.enabled` (BE-11): gives reviewers `review.batch`. */
  batchEnabled?: () => boolean;
  /** Reads `batch.enabled` now. */
  batchEnabledNow?: () => Promise<boolean>;
}

interface Snapshot {
  at: number;
  limits: Limits;
  hasEditor: boolean;
}

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null;
const integer = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

export function createAuthz(options: AuthzOptions): Authz {
  const { db, schema: S } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? CACHE_MS;
  const accessCache = new Map<string, { at: number; access: Access }>();
  let snapshot: Snapshot | undefined;
  let generation = 0;

  async function load(fresh = false): Promise<Snapshot> {
    if (!fresh && snapshot && now() - snapshot.at < ttl) return snapshot;
    const started = generation;
    const [limitRows, editorRows] = await Promise.all([
      db.query(`SELECT * FROM ${S}.app_limit WHERE id = 1`),
      db.query(
        `SELECT EXISTS (SELECT 1 FROM ${S}.team_member WHERE active AND roles && ARRAY['ADMIN', 'RULES_EDITOR']::text[])
           AS has_editor`
      ),
    ]);
    const row = limitRows.rows[0];
    const loaded: Snapshot = {
      at: now(),
      hasEditor: editorRows.rows[0]?.has_editor === true,
      limits: {
        defaultDailyProductLimit: integer(row?.default_daily_product_limit),
        monthlyCreditBudget: integer(row?.monthly_credit_budget),
        alertPercent: row ? Number(row.alert_percent) : 80,
        // no row yet (the table exists but nothing was written): the documented default
        defaultRoles: row ? normalizeRoles(row.default_roles) : [...DEFAULT_ROLES],
        version: row ? Number(row.version) : 0,
        updatedBy: row ? String(row.updated_by) : null,
        updatedAt: row ? iso(row.updated_at) : null,
      },
    };
    // a write that invalidated while this was loading must not be overwritten by what was read before it
    if (started === generation) snapshot = loaded;
    return loaded;
  }

  async function readAccess(rawEmail: string, fresh: boolean): Promise<Access> {
    const email = rawEmail.trim().toLowerCase();
    const cached = accessCache.get(email);
    if (!fresh && cached && now() - cached.at < ttl) return cached.access;
    const started = generation;
    const [member, state] = await Promise.all([
      db.query(`SELECT roles, active, daily_product_limit FROM ${S}.team_member WHERE email = $1`, [email]),
      load(fresh),
    ]);
    const row = member.rows[0];
    const active = row ? row.active === true : true;
    const roles = !active ? [] : row ? normalizeRoles(row.roles) : state.limits.defaultRoles;
    const access: Access = {
      email,
      roles,
      capabilities: capabilitiesFor(roles, { batchEnabled: options.batchEnabled?.() ?? false }),
      member: Boolean(row),
      active,
      dailyProductLimit: row ? integer(row.daily_product_limit) : null,
    };
    if (started === generation) {
      if (accessCache.size >= MAX_CACHED) accessCache.clear();
      accessCache.set(email, { at: now(), access });
    }
    return access;
  }

  const authz: Authz = {
    async access(rawEmail) {
      return readAccess(rawEmail, false);
    },

    async accessNow(rawEmail) {
      return readAccess(rawEmail, true);
    },

    async limits() {
      return (await load()).limits;
    },

    async rulesEditingClosed() {
      const { hasEditor, limits } = await load();
      return !hasEditor && !limits.defaultRoles.some((role) => role === 'ADMIN' || role === 'RULES_EDITOR');
    },

    batchEnabled() {
      return options.batchEnabled?.() ?? false;
    },

    async batchEnabledNow() {
      return options.batchEnabledNow ? options.batchEnabledNow() : (options.batchEnabled?.() ?? false);
    },

    invalidate() {
      generation += 1;
      accessCache.clear();
      snapshot = undefined;
    },

    async bootstrap() {
      await db.query(`INSERT INTO ${S}.app_limit (id, updated_by) VALUES (1, 'system') ON CONFLICT (id) DO NOTHING`);
      for (const member of bootstrapMembers(env)) {
        await db.query(
          `INSERT INTO ${S}.team_member (email, roles, source, updated_by)
           VALUES ($1, $2::text[], 'ENV_SEED', 'system') ON CONFLICT (email) DO NOTHING`,
          [member.email, member.roles]
        );
      }
      authz.invalidate();
    },
  };
  return authz;
}
