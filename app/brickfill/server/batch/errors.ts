import type { Response } from 'express';

/**
 * Error codes of the batch routes, in the `{ code, error }` shape of server/http-errors.ts. Kept here because that file
 * belongs to another task; the client translates `errors.<code>` and falls back to the English text.
 */
export const BATCH_ERRORS = {
  BATCH_DISABLED: 'Guarded batch approval is turned off for this workspace.',
  INVALID_BATCH: 'Invalid batch request.',
  INVALID_EAN: 'Invalid GTIN.',
  BATCH_NOT_FOUND: 'Batch not found.',
  NOT_IN_SAMPLE: 'This product is not in the sample of the batch.',
  BATCH_EMPTY: 'No product of this category is eligible for a batch.',
  BATCH_CLOSED: 'This batch was already released or cancelled.',
  BATCH_LOCKED: 'The batch cannot be released yet: judge the whole sample, with defects within the limit.',
  BATCH_CHANGED: 'The products changed since you looked at the batch. Review the list and confirm again.',
  SAMPLE_TOO_SMALL: 'Too many products left the batch: the sample no longer covers it. Draw a new batch.',
  BATCH_FAILED: 'Could not complete the batch operation.',
} as const;

export type BatchErrorCode = keyof typeof BATCH_ERRORS;

export function sendBatchError(
  res: Response,
  status: number,
  code: BatchErrorCode,
  extra: Record<string, unknown> = {}
) {
  res.status(status).json({ code, error: BATCH_ERRORS[code], ...extra });
}
