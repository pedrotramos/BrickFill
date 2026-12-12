import { withLock, type LockingPool, type Queryable } from '../lakebase-lock';
import type { Limits } from './service';

/**
 * What a person and the workspace have used (design 4.2): products today, credits this month. The queue tables of
 * BE-6/BE-7 (`work_item`) are the source once they exist; until then requests of the current release
 * (`enrichment_request`) count for the products and credits count as zero, so the numbers are real and never invented.
 */

/** The reservation per item when there is no history to take a median from (design 4.2: 8, usually 5-10). */
export const FALLBACK_CREDITS = 8;
const OPEN = `('QUEUED', 'CLAIMED', 'RUNNING')`;
const FINISHED = `('SUCCEEDED', 'FAILED')`;

async function tableExists(db: Queryable, name: string): Promise<boolean> {
  const found = await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [name]);
  return found.rows[0]?.exists === true;
}

/** Products the person asked for since local midnight in the workspace time zone, each counted once, not cancelled. */
export async function productsToday(
  db: Queryable,
  S: string,
  email: string,
  timezone: string,
  now: Date
): Promise<number> {
  const start = `(date_trunc('day', $2::timestamptz AT TIME ZONE $3) AT TIME ZONE $3)`;
  const queued = await tableExists(db, `${S}.work_item`);
  const result = queued
    ? await db.query(
        `SELECT count(DISTINCT w.ean)::int AS n
         FROM ${S}.work_item w JOIN ${S}.enrichment_request r ON r.id = w.request_id
         WHERE lower(r.requested_by) = $1 AND w.state <> 'CANCELLED' AND w.created_at >= ${start}`,
        [email, now.toISOString(), timezone]
      )
    : await db.query(
        `SELECT count(DISTINCT ean)::int AS n
         FROM ${S}.enrichment_request r, unnest(r.product_eans) AS ean
         WHERE lower(r.requested_by) = $1 AND r.state <> 'CANCELLED' AND r.requested_at >= ${start}`,
        [email, now.toISOString(), timezone]
      );
  return Number(result.rows[0]?.n ?? 0);
}

export interface BudgetView {
  /** Calendar month in the workspace time zone, `YYYY-MM`. */
  month: string;
  monthly: number | null;
  /** Credits spent this month plus the reservations of open items, rounded up. */
  used: number;
  /** The part of `used` that is still only reserved. */
  reserved: number;
  alertPercent: number;
  alert: boolean;
  /** Median credits of the last 200 finished items, rounded up: the reservation per item. */
  medianCredits: number;
}

export async function budgetView(db: Queryable, S: string, limits: Limits, timezone: string, now: Date) {
  const window = await db.query(
    `SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM') AS month,
            (date_trunc('month', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2) AS start`,
    [now.toISOString(), timezone]
  );
  const month = String(window.rows[0]!.month);
  let spent = 0;
  let reserved = 0;
  let median = FALLBACK_CREDITS;
  if (await tableExists(db, `${S}.work_item`)) {
    const sums = await db.query(
      `SELECT COALESCE(sum(CASE WHEN state IN ${FINISHED} AND finished_at >= $1 THEN COALESCE(credits_actual, 0) END), 0)::float8 AS spent,
              COALESCE(sum(CASE WHEN state IN ${OPEN} THEN reserved_credits END), 0)::float8 AS reserved
       FROM ${S}.work_item`,
      [window.rows[0]!.start]
    );
    spent = Number(sums.rows[0]?.spent ?? 0);
    reserved = Number(sums.rows[0]?.reserved ?? 0);
    const history = await db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY credits_actual)::float8 AS median
       FROM (SELECT credits_actual FROM ${S}.work_item
             WHERE credits_actual IS NOT NULL AND state IN ${FINISHED}
             ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 200) recent`
    );
    const found = history.rows[0]?.median;
    if (found !== null && found !== undefined) median = Math.ceil(Number(found));
  }
  const used = Math.ceil(spent + reserved);
  const monthly = limits.monthlyCreditBudget;
  const view: BudgetView = {
    month,
    monthly,
    used,
    reserved: Math.ceil(reserved),
    alertPercent: limits.alertPercent,
    alert: monthly !== null && used * 100 >= limits.alertPercent * monthly,
    medianCredits: median,
  };
  return view;
}

/** One BUDGET_ALERT event per month, however many times the budget is read (idempotent, under a lock). */
export async function recordBudgetAlert(pool: LockingPool, S: string, view: BudgetView): Promise<void> {
  if (!view.alert) return;
  await withLock(pool, `${S}.budget-alert`, async (client) => {
    await client.query(
      `INSERT INTO ${S}.audit_event
         (product_ean, event_type, actor, actor_id, actor_type, object_kind, object_id, reason, after_value)
       SELECT NULL, 'BUDGET_ALERT', 'system', NULL, 'SYSTEM', 'BUDGET', $1, $2, $3
       WHERE NOT EXISTS (SELECT 1 FROM ${S}.audit_event WHERE event_type = 'BUDGET_ALERT' AND object_id = $1)`,
      [
        view.month,
        `Credits used reached ${view.alertPercent}% of the monthly budget.`,
        JSON.stringify({ used: view.used, monthly: view.monthly, alertPercent: view.alertPercent }),
      ]
    );
  });
}
