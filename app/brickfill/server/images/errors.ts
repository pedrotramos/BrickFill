import type { Response } from 'express';
import type { Conflict } from '../routes/review-common';

/**
 * Error codes of the image routes, in the `{ code, error }` shape of server/http-errors.ts (that file belongs to another
 * task; the client falls back to the English `error` until it translates `errors.<code>`).
 */
export const IMAGE_ERRORS = {
  IMAGES_LOAD_FAILED: 'Could not load the images.',
  IMAGE_NOT_FOUND: 'Image not found.',
  IMAGE_SET_INVALID:
    'The image selection is not valid: it needs a cover in position 1, no gaps, and only usable images.',
  IMAGE_SET_STALE: 'The images of this product changed since you opened them. Check them again.',
  IMAGE_SAVE_FAILED: 'Could not save the images.',
  IMAGE_NOT_REJECTED: 'This image is not rejected.',
  IMAGES_JOB_DISABLED: 'Image uploads are not set up in this deployment (the images job id is missing).',
  IMAGE_UPLOAD_FAILED: 'Could not process the uploaded image. Try again.',
} as const;

export type ImageErrorCode = keyof typeof IMAGE_ERRORS;

export function sendImageError(
  res: Response,
  status: number,
  code: ImageErrorCode,
  extra: Record<string, unknown> = {}
) {
  res.status(status).json({ code, error: IMAGE_ERRORS[code], ...extra });
}

/** A 409 the page can explain (the ConflictDialog), as in review-common's `sendConflict`. */
export function sendImageConflict(res: Response, code: ImageErrorCode, conflict: Conflict) {
  res.status(409).json({ code, error: IMAGE_ERRORS[code], conflict });
}
