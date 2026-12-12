import type { Queryable } from '../lakebase-lock';

/**
 * What a person asked for today and what the workspace spent this month, for the plan and the confirmation (design
 * 4.2). Both read the queue table and the legacy request rows during the transition from the previous release, whose
 * requests have no work items.
 */

/** Distinct products the person asked for since local midnight in the workspace time zone, not cancelled. */
export async function productsRequestedToday(
  db: Queryable,
  S: string,
  email: string,
  timezone: string,
  now: Date
): Promise<number> {
  const start = `(date_trunc('day', $2::timestamptz AT TIME ZONE $3) AT TIME ZONE $3)`;
  // a database that has not been migrated to the queue yet has no work_item: only the legacy rows exist then
  const queued =
    (await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [`${S}.work_item`])).rows[0]?.exists === true;
  const fromItems = queued
    ? `SELECT w.ean
       FROM ${S}.work_item w JOIN ${S}.enrichment_request r ON r.id = w.request_id
       WHERE lower(r.requested_by) = $1 AND w.state <> 'CANCELLED' AND w.created_at >= ${start}
       UNION ALL`
    : '';
  const notItemised = queued ? `AND NOT EXISTS (SELECT 1 FROM ${S}.work_item w WHERE w.request_id = r.id)` : '';
  const result = await db.query(
    `SELECT count(DISTINCT ean)::int AS n FROM (
       ${fromItems}
       SELECT ean
       FROM ${S}.enrichment_request r, unnest(r.product_eans) AS ean
       WHERE lower(r.requested_by) = $1 AND r.state <> 'CANCELLED' AND r.requested_at >= ${start}
         ${notItemised}
     ) asked`,
    [email, now.toISOString(), timezone]
  );
  return Number(result.rows[0]?.n ?? 0);
}

export interface CreditHistory {
  sampleSize: number;
  min: number;
  median: number;
  max: number;
}

/** Credits per item over the last 200 finished items that have a figure: the median and the 10th/90th percentile. */
export async function creditHistory(db: Queryable, S: string): Promise<CreditHistory | null> {
  const found = await db.query(
    `SELECT count(*)::int AS n,
            percentile_cont(0.1) WITHIN GROUP (ORDER BY credits_actual)::float8 AS low,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY credits_actual)::float8 AS median,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY credits_actual)::float8 AS high
     FROM (SELECT credits_actual FROM ${S}.work_item
           WHERE credits_actual IS NOT NULL AND state IN ('SUCCEEDED', 'FAILED')
           ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 200) recent`
  );
  const row = found.rows[0];
  if (!row || Number(row.n) === 0) return null;
  return { sampleSize: Number(row.n), min: Number(row.low), median: Number(row.median), max: Number(row.high) };
}
