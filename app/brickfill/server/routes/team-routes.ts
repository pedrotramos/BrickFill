import type { Application } from 'express';
import { z } from 'zod';
import { readAppSchema, readTimezone } from '../app-config';
import { ROLES, normalizeRoles, requireCapability, type Authz, type Limits, type Role } from '../authz';
import { budgetView, recordBudgetAlert } from '../authz/usage';
import { sendError } from '../http-errors';
import { isValidEmail, reviewer, type Reviewer } from '../identity';
import { withLock, type LockingPool, type Queryable } from '../lakebase-lock';
import { VersionConflict, text, timestamp, type Row } from '../settings-events';

interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: { extend(fn: (app: Application) => void): void };
}

export interface TeamOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

const MAX_MEMBERS = 200;
const MAX_LIMIT = 1_000_000;
const MAX_CREDITS = 2_000_000_000;

const RoleName = z.enum(ROLES);
const Reason = z.string().trim().max(500).optional();

const Member = z
  .object({
    email: z
      .string()
      .trim()
      .transform((value) => value.toLowerCase())
      .refine(isValidEmail, 'must be an e-mail address'),
    roles: z.array(RoleName).max(ROLES.length),
    dailyProductLimit: z.number().int().min(0).max(MAX_LIMIT).nullable(),
    active: z.boolean(),
  })
  .strict();

const MembersBody = z
  .object({ members: z.array(Member).min(1).max(MAX_MEMBERS), reason: Reason })
  .strict()
  .refine((body) => new Set(body.members.map((member) => member.email)).size === body.members.length, {
    message: 'the same person appears twice',
    path: ['members'],
  });

const LimitsBody = z
  .object({
    defaultDailyProductLimit: z.number().int().min(0).max(MAX_LIMIT).nullable(),
    monthlyCreditBudget: z.number().int().min(0).max(MAX_CREDITS).nullable(),
    alertPercent: z.number().int().min(1).max(100),
    // never ADMIN: strangers are not administrators
    defaultRoles: z.array(z.enum(['REVIEWER', 'REQUESTER', 'RULES_EDITOR'])).max(3),
    expectedVersion: z.number().int().min(1),
    reason: Reason,
  })
  .strict();

class LastAdmin extends Error {}

interface MemberState {
  roles: Role[];
  dailyProductLimit: number | null;
  active: boolean;
}

const memberDto = (row: Row) => ({
  email: String(row.email),
  roles: normalizeRoles(row.roles),
  dailyProductLimit: row.daily_product_limit === null ? null : Number(row.daily_product_limit),
  active: row.active === true,
  source: String(row.source),
  updatedBy: text(row.updated_by) ?? '',
  updatedAt: timestamp(row.updated_at),
});

interface AuditChange {
  id: string;
  before: unknown;
  after: unknown;
  reason: string | undefined;
  user: Reviewer;
}

const auditParams = (change: AuditChange) => [
  change.before === null ? null : JSON.stringify(change.before),
  JSON.stringify(change.after),
  change.reason || null,
  change.user.email,
  change.user.id,
  change.id,
];

// One statement per event type, with the type written out: server/workflow.test.ts reads them to classify each one.
async function auditMember(client: Queryable, S: string, change: AuditChange) {
  await client.query(
    `INSERT INTO ${S}.audit_event
       (product_ean, event_type, before_value, after_value, reason, actor, actor_id, actor_type, object_kind, object_id)
     VALUES (NULL, 'TEAM_MEMBER_CHANGED', $1, $2, $3, $4, $5, 'PERSON', 'TEAM_MEMBER', $6)`,
    auditParams(change)
  );
}

async function auditLimits(client: Queryable, S: string, change: AuditChange) {
  await client.query(
    `INSERT INTO ${S}.audit_event
       (product_ean, event_type, before_value, after_value, reason, actor, actor_id, actor_type, object_kind, object_id)
     VALUES (NULL, 'TEAM_LIMITS_CHANGED', $1, $2, $3, $4, $5, 'PERSON', 'TEAM_LIMITS', $6)`,
    auditParams(change)
  );
}

/**
 * The team and its limits (design 4.2), for the people who run the workspace:
 * - GET /api/team/members (`team.manage`): the members and the workspace limits.
 * - PUT /api/team/members (`team.manage`): upserts up to 200 members in one transaction. There is no delete: a person
 *   leaves by being deactivated, which keeps the history. The last active ADMIN cannot lose the role or be
 *   deactivated (409 LAST_ADMIN); two requests racing for it are serialized by an advisory lock.
 * - PUT /api/team/limits (`budget.manage`): default daily limit, monthly credit budget, alert percent and default
 *   roles, with an expected version (409 TEAM_VERSION_CONFLICT).
 * - GET /api/team/budget (`budget.manage`): the month's credits used, reserved, the alert and the reservation estimate.
 * Every change is one audit event; a request that changes nothing writes nothing.
 */
export function setupTeamRoutes(appkit: AppKitWithLakebase, authz: Authz, options: TeamOptions = {}): void {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const S = readAppSchema(env).sql;
  const timezone = readTimezone(env);
  const lockKey = `${readAppSchema(env).name}.team`;
  const manage = requireCapability('team.manage');
  const budgetGuard = requireCapability('budget.manage');

  const limitsDto = (limits: Limits) => limits;

  async function listing(db: Queryable) {
    const members = await db.query(`SELECT * FROM ${S}.team_member ORDER BY email`);
    return { members: members.rows.map(memberDto), limits: limitsDto(await authz.limits()) };
  }

  appkit.server.extend((app) => {
    app.get('/api/team/members', manage, async (_req, res) => {
      try {
        res.json(await listing(appkit.lakebase));
      } catch (error) {
        console.error('[team] load failed', (error as Error).message);
        sendError(res, 500, 'TEAM_LOAD_FAILED');
      }
    });

    app.put('/api/team/members', manage, async (req, res) => {
      const user = reviewer(req, env);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      const body = MembersBody.safeParse(req.body);
      if (!body.success) {
        return sendError(res, 400, 'INVALID_TEAM', body.error.issues[0]?.message ?? undefined);
      }
      const { members, reason } = body.data;
      try {
        await withLock(appkit.lakebase.pool, lockKey, async (client) => {
          const before = (
            await client.query(`SELECT count(*)::int AS n FROM ${S}.team_member WHERE active AND 'ADMIN' = ANY(roles)`)
          ).rows[0]!.n as number;
          const current = new Map(
            (
              await client.query(`SELECT * FROM ${S}.team_member WHERE email = ANY($1::text[])`, [
                members.map((member) => member.email),
              ])
            ).rows.map((row) => [String(row.email), row])
          );
          for (const member of members) {
            const roles = normalizeRoles(member.roles);
            const next: MemberState = { roles, dailyProductLimit: member.dailyProductLimit, active: member.active };
            const row = current.get(member.email);
            const previous: MemberState | null = row
              ? {
                  roles: normalizeRoles(row.roles),
                  dailyProductLimit: row.daily_product_limit === null ? null : Number(row.daily_product_limit),
                  active: row.active === true,
                }
              : null;
            if (previous && JSON.stringify(previous) === JSON.stringify(next)) continue;
            await client.query(
              `INSERT INTO ${S}.team_member (email, roles, daily_product_limit, active, source, updated_by, updated_at)
               VALUES ($1, $2::text[], $3, $4, 'APP', $5, now())
               ON CONFLICT (email) DO UPDATE SET roles = EXCLUDED.roles,
                 daily_product_limit = EXCLUDED.daily_product_limit, active = EXCLUDED.active, source = 'APP',
                 updated_by = EXCLUDED.updated_by, updated_at = now()`,
              [member.email, roles, member.dailyProductLimit, member.active, user.email]
            );
            await auditMember(client, S, {
              id: member.email,
              before: previous,
              after: next,
              reason,
              user,
            });
          }
          const after = (
            await client.query(`SELECT count(*)::int AS n FROM ${S}.team_member WHERE active AND 'ADMIN' = ANY(roles)`)
          ).rows[0]!.n as number;
          if (before > 0 && after === 0) throw new LastAdmin();
        });
        authz.invalidate();
        res.json(await listing(appkit.lakebase));
      } catch (error) {
        authz.invalidate();
        if (error instanceof LastAdmin) return sendError(res, 409, 'LAST_ADMIN');
        console.error('[team] save failed', (error as Error).message);
        sendError(res, 500, 'TEAM_SAVE_FAILED');
      }
    });

    app.put('/api/team/limits', budgetGuard, async (req, res) => {
      const user = reviewer(req, env);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      const body = LimitsBody.safeParse(req.body);
      if (!body.success) {
        return sendError(res, 400, 'INVALID_TEAM', body.error.issues[0]?.message ?? undefined);
      }
      const next = body.data;
      try {
        await withLock(appkit.lakebase.pool, lockKey, async (client) => {
          const current = (await client.query(`SELECT * FROM ${S}.app_limit WHERE id = 1 FOR UPDATE`)).rows[0];
          if (!current || Number(current.version) !== next.expectedVersion) throw new VersionConflict();
          const defaultRoles = normalizeRoles(next.defaultRoles);
          const view = (source: Row) => ({
            defaultDailyProductLimit: source.default_daily_product_limit,
            monthlyCreditBudget: source.monthly_credit_budget,
            alertPercent: Number(source.alert_percent),
            defaultRoles: normalizeRoles(source.default_roles),
          });
          const before = view(current);
          const wanted = {
            defaultDailyProductLimit: next.defaultDailyProductLimit,
            monthlyCreditBudget: next.monthlyCreditBudget,
            alertPercent: next.alertPercent,
            defaultRoles,
          };
          // nothing changes: no new version, no author, no event (the member writes do the same)
          if (JSON.stringify(before) === JSON.stringify(wanted)) return;
          const row = (
            await client.query(
              `UPDATE ${S}.app_limit SET default_daily_product_limit = $1, monthly_credit_budget = $2,
                 alert_percent = $3, default_roles = $4::text[], version = version + 1, updated_by = $5, updated_at = now()
               WHERE id = 1 RETURNING *`,
              [next.defaultDailyProductLimit, next.monthlyCreditBudget, next.alertPercent, defaultRoles, user.email]
            )
          ).rows[0]!;
          await auditLimits(client, S, {
            id: 'workspace',
            before,
            after: view(row),
            reason: next.reason,
            user,
          });
        });
        authz.invalidate();
        res.json(await authz.limits());
      } catch (error) {
        authz.invalidate();
        if (error instanceof VersionConflict) return sendError(res, 409, 'TEAM_VERSION_CONFLICT');
        console.error('[team] limits save failed', (error as Error).message);
        sendError(res, 500, 'TEAM_SAVE_FAILED');
      }
    });

    app.get('/api/team/budget', budgetGuard, async (_req, res) => {
      try {
        const view = await budgetView(appkit.lakebase, S, await authz.limits(), timezone, now());
        await recordBudgetAlert(appkit.lakebase.pool, S, view).catch((error) =>
          console.error('[team] budget alert failed', (error as Error).message)
        );
        res.json(view);
      } catch (error) {
        console.error('[team] budget failed', (error as Error).message);
        sendError(res, 500, 'BUDGET_LOAD_FAILED');
      }
    });
  });
}
