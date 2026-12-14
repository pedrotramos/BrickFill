import type { Application } from 'express';
import { readAppSchema } from '../app-config';
import { normalizeRoles, requireCapability } from '../authz';
import { sendError } from '../http-errors';
import type { Queryable } from '../lakebase-lock';

interface AppKitWithLakebase {
  lakebase: Queryable;
  server: { extend(fn: (app: Application) => void): void };
}

/**
 * GET /api/team/roster (`catalog.read`, so every active member): who is on the team and with which roles, so the Team
 * page can show everybody what the roles mean in practice. Deliberately thin: e-mail and roles of the active members,
 * and nothing else. Daily limits, usage, the budget and who changed what stay behind `team.manage` / `budget.manage`
 * (`/api/team/members`, `/api/team/budget`). There is no display name to send: the team table holds none and the proxy
 * identity carries only the e-mail and the user id.
 */
export function setupRosterRoutes(appkit: AppKitWithLakebase, env: NodeJS.ProcessEnv = process.env): void {
  const S = readAppSchema(env).sql;
  const mayRead = requireCapability('catalog.read');
  appkit.server.extend((app) => {
    app.get('/api/team/roster', mayRead, async (_req, res) => {
      try {
        const { rows } = await appkit.lakebase.query(
          `SELECT email, roles FROM ${S}.team_member WHERE active ORDER BY email`
        );
        res.json({ members: rows.map((row) => ({ email: String(row.email), roles: normalizeRoles(row.roles) })) });
      } catch (error) {
        console.error('[roster] load failed', (error as Error).message);
        sendError(res, 500, 'TEAM_LOAD_FAILED');
      }
    });
  });
}
