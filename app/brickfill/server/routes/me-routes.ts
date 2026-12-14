import type { Application } from 'express';
import { readAppSchema, readTimezone } from '../app-config';
import type { Authz } from '../authz';
import { capabilitiesFor } from '../authz/capabilities';
import { budgetView, productsToday, recordBudgetAlert } from '../authz/usage';
import { sendError } from '../http-errors';
import { reviewer } from '../identity';
import type { LockingPool, Queryable } from '../lakebase-lock';

interface AppKitWithLakebase {
  lakebase: Queryable & { pool: LockingPool };
  server: { extend(fn: (app: Application) => void): void };
}

export interface MeOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/**
 * GET /api/me (design 4.13): who the signed-in person is to the app: roles, capabilities, their daily limit and what
 * they used today, the monthly budget, `setup.batchEnabled` (the workspace switch of guarded batch approval; it holds
 * for every role, ADMIN included) and `setup.rulesEditingClosed` (true while nobody can edit rules, so the screens can
 * say how to set `app_admins`). Any signed-in person, including a deactivated one (roles are then empty).
 */
export function setupMeRoutes(appkit: AppKitWithLakebase, authz: Authz, options: MeOptions = {}): void {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const S = readAppSchema(env).sql;
  const timezone = readTimezone(env);

  appkit.server.extend((app) => {
    app.get('/api/me', async (req, res) => {
      const user = reviewer(req, env);
      if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
      try {
        const [access, limits, closed] = await Promise.all([
          // a fresh role read: what the batch screens show must never rest on a role that was changed a moment ago
          (authz.accessNow ?? authz.access).call(authz, user.email),
          authz.limits(),
          authz.rulesEditingClosed(),
        ]);
        // the workspace switch is read now, and the batch capability follows it: a person never sees it stale
        const batchEnabled = (await authz.batchEnabledNow?.()) ?? authz.batchEnabled?.() ?? false;
        const when = now();
        const [usedToday, budget] = await Promise.all([
          productsToday(appkit.lakebase, S, user.email, timezone, when),
          budgetView(appkit.lakebase, S, limits, timezone, when),
        ]);
        await recordBudgetAlert(appkit.lakebase.pool, S, budget).catch((error) =>
          console.error('[me] budget alert failed', (error as Error).message)
        );
        res.json({
          email: user.email,
          roles: access.roles,
          capabilities: capabilitiesFor(access.roles, { batchEnabled }),
          limits: { dailyProducts: access.dailyProductLimit ?? limits.defaultDailyProductLimit, usedToday },
          budget: {
            monthly: budget.monthly,
            used: budget.used,
            alertPercent: budget.alertPercent,
            alert: budget.alert,
          },
          setup: { rulesEditingClosed: closed, batchEnabled },
        });
      } catch (error) {
        console.error('[me] failed', (error as Error).message);
        sendError(res, 500, 'ME_LOAD_FAILED');
      }
    });
  });
}
