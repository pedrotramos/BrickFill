import type { Response } from 'express';

/**
 * Error codes of the audit routes, in the `{ code, error }` shape of server/http-errors.ts. Kept here because that
 * file belongs to another task; the client falls back to the English `error` until it translates `errors.<code>`.
 */
export const AUDIT_ERRORS = {
  INVALID_AUDIT_QUERY: 'Invalid audit filter.',
  AUDIT_LOAD_FAILED: 'Could not load the audit log.',
  AUDIT_EXPORT_FORBIDDEN: 'Only an administrator can export the audit log.',
  AUDIT_EXPORT_FAILED: 'Could not export the audit log.',
} as const;

export type AuditErrorCode = keyof typeof AUDIT_ERRORS;

export function sendAuditError(res: Response, status: number, code: AuditErrorCode, detail?: string) {
  res.status(status).json({ code, error: detail ? `${AUDIT_ERRORS[code]} ${detail}` : AUDIT_ERRORS[code] });
}
