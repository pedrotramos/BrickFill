/**
 * The failure codes of a product in a run: what a retry may do and what it costs. A copy of the registry the server
 * exports (`config/failure-codes.json`); `failure-codes.test.ts` fails when the two drift apart.
 */

export type FailureAction = 'RETRY' | 'ATTACH_EVIDENCE' | 'NOTIFY_ADMIN' | 'LEAVE_EMPTY' | 'NONE';

export interface FailureInfo {
  scope: string;
  retryable: boolean;
  /** Credits one retry spends; `null` when it depends on how far the product got. */
  retryCredits: number | null;
  action: FailureAction | string;
}

export const FAILURE_CODES: Readonly<Record<string, FailureInfo>> = {
  BLANK_SCREENSHOT: { scope: 'PRODUCT', retryable: true, retryCredits: 1, action: 'RETRY' },
  NO_REFERENCE: { scope: 'PRODUCT', retryable: false, retryCredits: 0, action: 'ATTACH_EVIDENCE' },
  SOURCE_BLOCKED: { scope: 'PRODUCT', retryable: false, retryCredits: 0, action: 'NONE' },
  NO_SOURCES_FOUND: { scope: 'PRODUCT', retryable: false, retryCredits: 0, action: 'ATTACH_EVIDENCE' },
  PAGE_TIMEOUT: { scope: 'PRODUCT', retryable: true, retryCredits: 1, action: 'RETRY' },
  EDITORIAL_RULE_FAILED: { scope: 'PRODUCT', retryable: false, retryCredits: 0, action: 'NONE' },
  CREDITS_EXHAUSTED: { scope: 'RUN', retryable: false, retryCredits: 0, action: 'NOTIFY_ADMIN' },
  BUDGET_EXHAUSTED: { scope: 'RUN', retryable: false, retryCredits: 0, action: 'NOTIFY_ADMIN' },
  MODEL_UNAVAILABLE: { scope: 'RUN', retryable: true, retryCredits: null, action: 'RETRY' },
  MODEL_INCOMPATIBLE: { scope: 'RUN', retryable: false, retryCredits: 0, action: 'NOTIFY_ADMIN' },
  RUN_CANCELLED: { scope: 'RUN', retryable: true, retryCredits: null, action: 'RETRY' },
  JOB_FAILED: { scope: 'RUN', retryable: true, retryCredits: null, action: 'RETRY' },
  JOB_ENDED_OPEN: { scope: 'RUN', retryable: true, retryCredits: null, action: 'RETRY' },
  IMG_FETCH_BLOCKED: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_FETCH_FAILED: { scope: 'IMAGE', retryable: true, retryCredits: 0, action: 'RETRY' },
  IMG_TOO_LARGE: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_NOT_IMAGE: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_DECODE_FAILED: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_TOO_SMALL: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_DUPLICATE: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_WATERMARK: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_WRONG_PRODUCT: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_ROLE_EXCLUDED: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_BG_NOT_NORMALIZABLE: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'NONE' },
  IMG_VISION_FAILED: { scope: 'IMAGE', retryable: true, retryCredits: 0, action: 'RETRY' },
  IMG_NO_CANDIDATES: { scope: 'IMAGE', retryable: false, retryCredits: 0, action: 'LEAVE_EMPTY' },
};

/** What is known of a code; one the registry lacks is shown as it is, never retried. */
export function failureInfo(code: string): FailureInfo & { known: boolean } {
  const info = Object.hasOwn(FAILURE_CODES, code) ? FAILURE_CODES[code] : undefined;
  return info
    ? { ...info, known: true }
    : { scope: 'PRODUCT', retryable: false, retryCredits: 0, action: 'NONE', known: false };
}
