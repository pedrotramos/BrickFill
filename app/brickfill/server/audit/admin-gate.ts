import type { Reviewer } from '../identity';
import type { Queryable } from '../lakebase-lock';

/**
 * Who may export the audit log: an active ADMIN of `<app schema>.team_member` (design 4.2). Closed by default: before
 * BE-4 creates that table nobody is ADMIN, and a failed lookup refuses too. The one place that decides it, so BE-4 can
 * replace it with requireCapability('audit.export').
 */
export async function canExportAudit(db: Queryable, S: string, user: Reviewer): Promise<boolean> {
  try {
    const table = await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [`${S}.team_member`]);
    if (table.rows[0]?.exists !== true) return false;
    const member = await db.query(
      `SELECT 1 AS found FROM ${S}.team_member WHERE email = $1 AND active AND 'ADMIN' = ANY(roles)`,
      [user.email.trim().toLowerCase()]
    );
    return member.rows.length > 0;
  } catch {
    return false;
  }
}
