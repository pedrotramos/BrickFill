/**
 * The state of a request, derived from its work items (design 4.5): the job writes items, never the request, so the
 * request is whatever its items say. One SQL expression, used by the views and by the reconciler that stores it, so the
 * two cannot disagree.
 */

/** Per-request counts over `work_item w`. Use inside a LATERAL subquery aliased as `a` (or any alias, see `derivedState`). */
export const ITEM_COUNTS_SQL = `
  count(*)::int AS total,
  (count(*) FILTER (WHERE w.state = 'QUEUED'))::int AS queued,
  (count(*) FILTER (WHERE w.state IN ('CLAIMED', 'RUNNING')))::int AS running,
  (count(*) FILTER (WHERE w.state = 'SUCCEEDED'))::int AS succeeded,
  (count(*) FILTER (WHERE w.state = 'FAILED'))::int AS failed,
  (count(*) FILTER (WHERE w.state IN ('CANCELLED', 'SKIPPED')))::int AS cancelled`;

/**
 * QUEUED: nothing started. RUNNING: something is running, or some finished while others wait. Finished: SUCCEEDED when
 * any product succeeded (the counts say how many failed), FAILED when every product failed, CANCELLED when nobody ran.
 * A request without items (the previous release's) keeps the state it was stored with.
 */
export const derivedState = (alias: string, stored: string) => `CASE
  WHEN ${alias}.total = 0 THEN ${stored}
  WHEN ${alias}.running > 0 OR (${alias}.queued > 0 AND ${alias}.queued < ${alias}.total) THEN 'RUNNING'
  WHEN ${alias}.queued > 0 THEN 'QUEUED'
  WHEN ${alias}.succeeded > 0 THEN 'SUCCEEDED'
  WHEN ${alias}.failed > 0 THEN 'FAILED'
  ELSE 'CANCELLED'
END`;

export const TERMINAL_REQUEST_STATES = ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const;
export type RequestState = 'QUEUED' | 'RUNNING' | (typeof TERMINAL_REQUEST_STATES)[number];
