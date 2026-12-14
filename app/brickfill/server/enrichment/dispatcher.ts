import { type EnrichmentConfig, type JobRunner, queueJobParameters } from '../enrichment-job';
import type { LockingPool, Queryable } from '../lakebase-lock';
import { tryLocked } from './lock';

export type TickReason =
  | 'STARTED'
  | 'OFF'
  | 'LOCKED'
  | 'NOTHING_QUEUED'
  | 'RUN_OPEN'
  | 'START_FAILED'
  | 'LOOKUP_FAILED';

export interface TickResult {
  started: boolean;
  reason: TickReason;
  jobRunId?: number;
}

export interface DispatcherDeps {
  db: Queryable & { pool: LockingPool };
  /** Quoted app schema. */
  schema: string;
  runner: JobRunner | null;
  config: Pick<EnrichmentConfig, 'jobId' | 'maxProducts'>;
  /** False when ENRICHMENT_DISPATCH=off: requests are accepted and stay queued. */
  enabled: boolean;
}

/**
 * Starts the one queue run (design 4.5). Every 30 s, and only on the instance that holds the advisory lock: if items
 * are QUEUED and no run is open (no claimed or running item, no active Jobs run of the job), run the job with
 * `source=queue`. The items were written before this is called and are not touched by it: a failed `runNow` leaves
 * them QUEUED for the next turn, so a run can never exist without durable rows, and rows are never left behind a run
 * that was not started (the orphaned run of the previous release).
 */
export function createDispatcher(deps: DispatcherDeps) {
  const { db, schema: S } = deps;

  async function tick(): Promise<TickResult> {
    const { runner, config } = deps;
    if (!deps.enabled || !runner || config.jobId === null) return { started: false, reason: 'OFF' };
    const jobId = config.jobId;
    const attempt = await tryLocked<TickResult>(db.pool, `${S}.enrichment-dispatcher`, async (client) => {
      const queued = await client.query(
        `SELECT EXISTS (SELECT 1 FROM ${S}.work_item WHERE state = 'QUEUED' AND NOT cancel_requested) AS queued`
      );
      if (queued.rows[0]?.queued !== true) return { started: false, reason: 'NOTHING_QUEUED' };
      const claimed = await client.query(
        `SELECT EXISTS (SELECT 1 FROM ${S}.work_item WHERE state IN ('CLAIMED', 'RUNNING')) AS open`
      );
      if (claimed.rows[0]?.open === true) return { started: false, reason: 'RUN_OPEN' };
      try {
        // the job has max_concurrent_runs 1; the Jobs API also covers the minutes before a run claims its items
        if ((await runner.active(jobId)).length > 0) return { started: false, reason: 'RUN_OPEN' };
      } catch (error) {
        console.error('[enrichment] could not list the active runs', (error as Error).message);
        return { started: false, reason: 'LOOKUP_FAILED' };
      }
      try {
        const jobRunId = await runner.start(jobId, queueJobParameters(config));
        return { started: true, reason: 'STARTED', jobRunId };
      } catch (error) {
        console.error('[enrichment] could not start the queue run; the items stay queued', (error as Error).message);
        return { started: false, reason: 'START_FAILED' };
      }
    });
    return attempt.locked ? attempt.value : { started: false, reason: 'LOCKED' };
  }

  return { tick };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
