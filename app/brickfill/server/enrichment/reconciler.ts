import type { JobRunner } from '../enrichment-job';
import type { LockingPool, Queryable } from '../lakebase-lock';
import { tryLocked } from './lock';
import { derivedState, ITEM_COUNTS_SQL, TERMINAL_REQUEST_STATES } from './states';

export interface ReconcileReport {
  failedItems: number;
  cancelledItems: number;
  requests: number;
}

export interface ReconcilerDeps {
  db: Queryable & { pool: LockingPool };
  schema: string;
  runner: JobRunner | null;
  now: () => Date;
}

/**
 * Closes what the job could not (design 4.5), every minute and on one instance at a time:
 * - the open items of a Jobs run that ended unsuccessfully become FAILED(JOB_FAILED) (CANCELLED(RUN_CANCELLED) when
 *   their cancellation had been asked for), so a crashed run never leaves a product "enriching" for ever. A run that
 *   is still running, or that succeeded, is left to the job: it closes its own items.
 * - the stored state of each request is brought in step with its items (the job never writes it).
 * A Jobs API error for one run leaves its items as they are and does not stop the others.
 */
export function createReconciler(deps: ReconcilerDeps) {
  const { db, schema: S } = deps;

  async function closeRun(client: Queryable, jobRunId: number, message: string | null, at: string) {
    const closed = await client.query(
      `UPDATE ${S}.work_item
       SET state = CASE WHEN cancel_requested THEN 'CANCELLED' ELSE 'FAILED' END,
           error_code = CASE WHEN cancel_requested THEN 'RUN_CANCELLED' ELSE 'JOB_FAILED' END,
           error_params = COALESCE(error_params, '{}'::jsonb) ||
             jsonb_strip_nulls(jsonb_build_object('jobRunId', job_run_id, 'message', $3::text)),
           finished_at = $2::timestamptz, stage_at = $2::timestamptz
       WHERE job_run_id = $1 AND state IN ('CLAIMED', 'RUNNING')
       RETURNING state`,
      [jobRunId, at, message]
    );
    return closed.rows.map((row) => String(row.state));
  }

  async function reconcile(): Promise<ReconcileReport> {
    const report: ReconcileReport = { failedItems: 0, cancelledItems: 0, requests: 0 };
    const attempt = await tryLocked(db.pool, `${S}.enrichment-reconciler`, async (client) => {
      const at = deps.now().toISOString();
      if (deps.runner) {
        const open = await client.query(
          `SELECT DISTINCT job_run_id FROM ${S}.work_item
           WHERE state IN ('CLAIMED', 'RUNNING') AND job_run_id IS NOT NULL ORDER BY job_run_id`
        );
        for (const row of open.rows) {
          const jobRunId = Number(row.job_run_id);
          try {
            const run = await deps.runner.run(jobRunId);
            if (run.state !== 'FAILED') continue;
            for (const state of await closeRun(client, jobRunId, run.message, at)) {
              if (state === 'CANCELLED') report.cancelledItems += 1;
              else report.failedItems += 1;
            }
          } catch (error) {
            console.error('[enrichment] could not reconcile run', jobRunId, (error as Error).message);
          }
        }
      }
      const synced = await client.query(
        `UPDATE ${S}.enrichment_request r
         SET state = d.state,
             finished_at = CASE WHEN d.state IN (${TERMINAL_REQUEST_STATES.map((s) => `'${s}'`).join(', ')})
                                THEN COALESCE(r.finished_at, $1::timestamptz) ELSE NULL END
         FROM (
           SELECT r2.id, ${derivedState('a', 'r2.state')} AS state, a.total
           FROM ${S}.enrichment_request r2
           CROSS JOIN LATERAL (SELECT ${ITEM_COUNTS_SQL} FROM ${S}.work_item w WHERE w.request_id = r2.id) a
         ) d
         WHERE r.id = d.id AND d.total > 0 AND r.state IS DISTINCT FROM d.state
         RETURNING r.id`,
        [at]
      );
      report.requests = synced.rows.length;
    });
    return attempt.locked ? report : { failedItems: 0, cancelledItems: 0, requests: 0 };
  }

  return { reconcile };
}

export type Reconciler = ReturnType<typeof createReconciler>;
