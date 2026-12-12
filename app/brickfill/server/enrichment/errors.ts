import type { Response } from 'express';
import { ERROR_MESSAGES, type ErrorCode } from '../http-errors';

/**
 * The error codes of the plan, the queue and the runs. Same contract as every route: `{ code, error }`, the client
 * translates `errors.<code>`. Kept here (not in http-errors.ts) so the queue work does not touch the shared file.
 */
export const ENRICHMENT_ERRORS = {
  INVALID_PLAN: 'Invalid enrichment request.',
  PLAN_STALE: 'The plan changed while you were looking at it. Review it again.',
  NOTHING_TO_RUN: 'There is nothing to enrich in this plan.',
  USER_LIMIT: 'You reached your daily product limit.',
  BUDGET_EXCEEDED: 'The monthly credit budget is used up.',
  IDEMPOTENCY_KEY_REUSED: 'This request key was already used for a different request.',
  INVALID_RUN: 'Invalid run.',
  RUN_NOT_FOUND: 'Run not found.',
  RUN_NOT_CANCELLABLE: 'This run has nothing left to cancel.',
  RUNS_LOAD_FAILED: 'Could not load the runs.',
  RUN_CANCEL_FAILED: 'Could not cancel the run.',
  ENRICHMENT_PLAN_FAILED: 'Could not prepare the enrichment plan.',
  ENRICHMENT_QUEUE_FAILED: 'Could not queue the enrichment request.',
  SIGNALS_UNAVAILABLE: 'This catalog has no impact signals yet, so it cannot be ordered by impact.',
} as const;

export type EnrichmentErrorCode = keyof typeof ENRICHMENT_ERRORS | ErrorCode;

export function sendEnrichmentError(
  res: Response,
  status: number,
  code: EnrichmentErrorCode,
  extra: Record<string, unknown> = {}
): void {
  const error =
    code in ENRICHMENT_ERRORS
      ? ENRICHMENT_ERRORS[code as keyof typeof ENRICHMENT_ERRORS]
      : ERROR_MESSAGES[code as ErrorCode];
  res.status(status).json({ code, error, ...extra });
}

/** A failure with its HTTP answer, thrown by the services and turned into a response by the routes. */
export class EnrichmentError extends Error {
  constructor(
    readonly status: number,
    readonly code: EnrichmentErrorCode,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(code);
  }
}
