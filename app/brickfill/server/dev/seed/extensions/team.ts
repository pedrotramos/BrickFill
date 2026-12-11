import { DEV_USERS } from '../../dev-users';
import type { Layer } from '../layers';
import { insertRows } from '../sql';

export function teamRows() {
  return {
    members: DEV_USERS.map((user) => ({
      email: user.email,
      roles: [...user.roles],
      daily_product_limit: user.dailyProductLimit,
      active: true,
      source: 'APP',
      updated_by: 'ana.admin@fixture.example',
    })),
    limits: {
      id: 1,
      default_daily_product_limit: 30,
      monthly_credit_budget: 2000,
      alert_percent: 80,
      default_roles: ['REVIEWER', 'REQUESTER'],
      version: 1,
      updated_by: 'ana.admin@fixture.example',
    },
  };
}

/** Three members with distinct roles and limits, and the workspace limits. Needs `team_member`, `app_limit` (BE-4). */
export const teamLayer: Layer = {
  id: 'team',
  description: 'the three fixture users with their roles and limits',
  requires: [
    { schema: 'app', table: 'team_member' },
    { schema: 'app', table: 'app_limit' },
  ],
  async apply(db, { schemas }) {
    const rows = teamRows();
    await insertRows(db, `${schemas.app.sql}.team_member`, rows.members);
    await insertRows(db, `${schemas.app.sql}.app_limit`, [rows.limits]);
  },
};
