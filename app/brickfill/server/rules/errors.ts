import type { Response } from 'express';

/**
 * Error codes of the rules routes, in the `{ code, error }` shape of server/http-errors.ts. Kept here because that
 * file belongs to another task; the client falls back to the English `error` until it translates `errors.<code>`.
 */
export const RULES_ERRORS = {
  RULE_CONFLICT:
    'A category template and an override of the same category cannot both set the same rule. Remove it from one of them.',
  INVALID_RULE_TARGET: 'Invalid department, category or subcategory id.',
  RULE_TARGET_NOT_FOUND: 'This department, category or subcategory is not in the catalog.',
  RULES_LOAD_FAILED: 'Could not load the rules.',
} as const;

export type RulesErrorCode = keyof typeof RULES_ERRORS;

export function sendRulesError(
  res: Response,
  status: number,
  code: RulesErrorCode,
  extra: Record<string, unknown> = {}
) {
  res.status(status).json({ code, error: RULES_ERRORS[code], ...extra });
}
