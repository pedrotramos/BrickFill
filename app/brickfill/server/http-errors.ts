import type { Response } from 'express';

/**
 * Every error response is `{ code, error }`: the client translates `errors.<code>` and falls back to the English
 * `error` text when it has no translation.
 */
export const ERROR_MESSAGES = {
  UNIDENTIFIED_USER: 'User not identified. Open the app through its Databricks Apps URL.',
  INVALID_EAN: 'Invalid GTIN.',
  REVIEW_LOAD_FAILED: 'Could not load the review.',
  INVALID_REVIEW: 'Invalid review data.',
  REVIEW_SAVE_FAILED: 'Could not save the review.',
  REVIEW_STALE: 'This product changed since you opened it (a new enrichment, an edit or an evidence). Check it again.',
  NOTHING_TO_APPROVE:
    'The enrichment of this product failed: there is no content to approve. Reject it or enrich it again.',
  REASON_REQUIRED: 'A reason is required: choose one (a note when it is Other), or write why in 3 to 500 characters.',
  BLOCKED: 'This product cannot be approved yet. Resolve what is listed.',
  REASON_OR_SOURCE_REQUIRED: 'Add a source, or a reason of at least 10 characters, for this edit.',
  EDITORIAL_RULE_FAILED: 'The text breaks an editorial rule (length, emojis or links).',
  INVALID_CHECK: 'Invalid attribute check.',
  INVALID_CRITICALITY: 'Invalid criticality.',
  RULE_CONFLICT: 'Someone else changed this rule. Reload and try again.',
  INVALID_ATTRIBUTE_OVERRIDE: 'Invalid attribute edit.',
  INVALID_SCREENSHOT: 'Invalid screenshot; upload the image again.',
  OVERRIDE_CONFLICT: 'Another edit of this attribute was saved at the same time. Reload the product.',
  OVERRIDE_SAVE_FAILED: 'Could not save the attribute edit.',
  INVALID_ATTRIBUTE: 'Invalid attribute.',
  NO_ACTIVE_OVERRIDE: 'This attribute has no active edit.',
  OVERRIDE_RESTORE_FAILED: 'Could not restore the original AI value of the attribute.',
  INVALID_PRODUCT_OR_ATTRIBUTE: 'Invalid product or attribute.',
  SCREENSHOT_TOO_LARGE: 'The screenshot must be at most 10 MB.',
  UNSUPPORTED_IMAGE_TYPE: 'Upload a PNG, JPEG or WebP image.',
  SCREENSHOT_SAVE_FAILED: 'Could not save the screenshot.',
  EVIDENCE_SAVE_FAILED: 'Could not save the evidence.',
  INVALID_EVIDENCE: 'Invalid evidence.',
  EVIDENCE_URL_NOT_HTTPS: 'The source URL must start with https://.',
  EVIDENCE_MISSING: 'Provide a screenshot, or the source URL with the excerpt that proves the value.',
  EVIDENCE_NOT_FOUND: 'Evidence not found.',
  LAST_EVIDENCE: 'This is the only evidence of the edit. Add another one before removing it, or restore the AI value.',
  EVIDENCE_REMOVE_FAILED: 'Could not remove the evidence.',
  LAKEBASE_QUERY_UNAVAILABLE: 'This Lakebase query is not available.',
  MISSING_QUERY_PARAMETER: 'A required query parameter is missing.',
  LAKEBASE_QUERY_FAILED: 'Could not query the Lakebase tables.',
  SETTINGS_LOAD_FAILED: 'Could not load the settings.',
  SETTINGS_SAVE_FAILED: 'Could not save the settings.',
  SETTINGS_VERSION_CONFLICT: 'Someone else changed these settings. Reload and try again.',
  SETTINGS_FORBIDDEN: 'You are not allowed to change the settings.',
  INVALID_SETTINGS: 'Invalid settings.',
  INSTRUCTIONS_LOAD_FAILED: 'Could not load the agent instructions.',
  INSTRUCTIONS_SAVE_FAILED: 'Could not save the agent instructions.',
  INSTRUCTIONS_VERSION_CONFLICT: 'Someone else changed the agent instructions. Reload and try again.',
  INSTRUCTIONS_FORBIDDEN: 'You are not allowed to change the agent instructions.',
  INVALID_INSTRUCTIONS: 'Invalid agent instructions.',
  TEMPLATES_LOAD_FAILED: 'Could not load the category templates.',
  TEMPLATE_SAVE_FAILED: 'Could not save the category template.',
  TEMPLATE_VERSION_CONFLICT: 'Someone else changed this category template. Reload and try again.',
  TEMPLATE_EXISTS: 'A category template with this identifier already exists.',
  INVALID_TEMPLATE: 'Invalid category template.',
  REQUIREMENTS_LOAD_FAILED: 'Could not load the attribute requirements.',
  REQUIREMENT_SAVE_FAILED: 'Could not save the attribute requirement.',
  REQUIREMENT_VERSION_CONFLICT: 'Someone else changed this attribute requirement. Reload and try again.',
  INVALID_REQUIREMENT: 'Invalid attribute requirement.',
  ENRICHMENT_DISABLED: 'Enrichment from the app is not set up in this deployment (the enrichment job id is missing).',
  ENRICHMENT_TOO_MANY: 'Too many products selected.',
  ENRICHMENT_IN_PROGRESS: 'One of these products is already being enriched. Wait for that run to finish.',
  ENRICHMENT_START_FAILED:
    'Could not start the enrichment job. Check that the app may run it (bundle run grant_access) and try again.',
  ENRICHMENT_LOAD_FAILED: 'Could not load the enrichment requests.',
  CROSS_ORIGIN_FORBIDDEN: 'Cross-site requests are not allowed.',
  UPLOAD_HEADER_REQUIRED: 'The upload must come from the BrickFill app.',
  RATE_LIMITED: 'Too many requests. Wait a moment and try again.',
  FORBIDDEN: 'Your role does not allow this action.',
  AUTHZ_UNAVAILABLE: 'Could not check your permissions. Try again in a moment.',
  INVALID_TEAM: 'Invalid team data.',
  LAST_ADMIN: 'There must be at least one active administrator.',
  TEAM_VERSION_CONFLICT: 'Someone else changed these limits. Reload and try again.',
  TEAM_LOAD_FAILED: 'Could not load the team.',
  TEAM_SAVE_FAILED: 'Could not save the team.',
  BUDGET_LOAD_FAILED: 'Could not load the budget.',
  ME_LOAD_FAILED: 'Could not load your profile.',
  NOT_FOUND: 'Not found.',
  INTERNAL_ERROR: 'Unexpected error.',
} as const;

export type ErrorCode = keyof typeof ERROR_MESSAGES;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && value in ERROR_MESSAGES;
}

export function sendError(res: Response, status: number, code: ErrorCode, error: string = ERROR_MESSAGES[code]) {
  res.status(status).json({ code, error });
}
