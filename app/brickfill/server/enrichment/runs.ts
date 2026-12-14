import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Access } from '../authz';
import { isActive, type JobRunner } from '../enrichment-job';
import { withLock, type LockingPool, type Queryable } from '../lakebase-lock';
import { EnrichmentError } from './errors';
import type { Schemas } from './facts';
import { closeJobRun } from './reconciler';
import { derivedState, ITEM_COUNTS_SQL } from './states';

/**
 * The runs API (design 4.5, ui-spec 8): one run is one request with its work items. Reads are plain SQL over the
 * queue table; cancel and retry change nothing the person did not ask for, and retry only builds a plan.
 */

export const DEFAULT_STALE_AFTER_MINUTES = 45;
const DEFAULT_WINDOW_DAYS = 7;
const MAX_RUNS = 100;
const ID = /^\d{1,18}$/;

export interface RunsDeps {
  db: Queryable & { pool: LockingPool };
  schemas: Schemas;
  runner: JobRunner | null;
  jobId: number | null;
  now: () => Date;
  /** Workspace host (DATABRICKS_HOST), to link the Jobs run of each item. */
  host: string | null;
  staleAfterMinutes: number;
}

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' ? new Date(value).toISOString() : null;
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** `https://host` from DATABRICKS_HOST, which may come without the scheme or with a trailing slash. */
export function workspaceHost(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.DATABRICKS_HOST?.trim();
  if (!raw || raw.toLowerCase() === 'none') return null;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, '');
}

/** The failure codes a retry may take again, from the registry exported for the app. */
export function retryableCodes(directory = join(process.cwd(), 'config')): Set<string> {
  try {
    const registry = JSON.parse(readFileSync(join(directory, 'failure-codes.json'), 'utf8')) as {
      code: string;
      retryable: boolean;
    }[];
    return new Set(registry.filter((entry) => entry.retryable).map((entry) => entry.code));
  } catch {
    return new Set();
  }
}

export function parseRunId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new EnrichmentError(400, 'INVALID_RUN');
  return value;
}

export function createRuns(deps: RunsDeps) {
  const { db, schemas } = deps;
  const S = schemas.app;

  const runSelect = `
    SELECT r.id, r.source, r.requested_by, r.requested_at, r.collect_images, a.*,
           ${derivedState('a', 'r.state')} AS state
    FROM ${S}.enrichment_request r
    CROSS JOIN LATERAL (
      SELECT ${ITEM_COUNTS_SQL},
             COALESCE(sum(w.reserved_credits), 0)::int AS credits_estimated,
             sum(w.credits_actual)::float8 AS credits_actual,
             min(w.started_at) AS started_at,
             max(w.finished_at) AS last_finished_at
      FROM ${S}.work_item w WHERE w.request_id = r.id
    ) a`;

  function runView(row: Record<string, unknown>) {
    const open = Number(row.queued) + Number(row.running) > 0;
    return {
      id: String(row.id),
      source: String(row.source),
      requestedBy: String(row.requested_by),
      requestedAt: iso(row.requested_at),
      state: String(row.state),
      collectImages: row.collect_images === true,
      counts: {
        total: Number(row.total),
        queued: Number(row.queued),
        running: Number(row.running),
        succeeded: Number(row.succeeded),
        failed: Number(row.failed),
        cancelled: Number(row.cancelled),
      },
      creditsEstimated: Number(row.credits_estimated),
      creditsActual: num(row.credits_actual),
      startedAt: iso(row.started_at),
      finishedAt: open ? null : iso(row.last_finished_at),
    };
  }

  /** Runs with activity since `since` (default a week), and every run that is still open, newest first. */
  async function list(since: Date | null) {
    const from = since ?? new Date(deps.now().getTime() - DEFAULT_WINDOW_DAYS * 86_400_000);
    const found = await db.query(
      `${runSelect}
       WHERE a.total > 0 AND (r.requested_at >= $1::timestamptz OR a.queued + a.running > 0 OR a.last_finished_at >= $1::timestamptz)
       ORDER BY r.requested_at DESC, r.id DESC LIMIT ${MAX_RUNS}`,
      [from.toISOString()]
    );
    return found.rows.map(runView);
  }

  function itemView(row: Record<string, unknown>) {
    const now = deps.now().getTime();
    const open = row.state === 'CLAIMED' || row.state === 'RUNNING';
    const started = row.started_at instanceof Date ? row.started_at.getTime() : null;
    const finished = row.finished_at instanceof Date ? row.finished_at.getTime() : null;
    const moved = [row.stage_at, row.started_at, row.created_at].find((v) => v instanceof Date) as Date | undefined;
    const end = finished ?? (open ? now : null);
    const jobRunId = num(row.job_run_id);
    return {
      ean: String(row.ean),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      stage: String(row.stage),
      state: String(row.state),
      errorCode: row.error_code === null ? null : String(row.error_code),
      errorParams: row.error_params ?? null,
      creditsEstimated: Number(row.reserved_credits),
      creditsActual: num(row.credits_actual),
      durationMs: started !== null && end !== null ? end - started : null,
      jobRunUrl:
        deps.host && deps.jobId !== null && jobRunId !== null
          ? `${deps.host}/jobs/${deps.jobId}/runs/${jobRunId}`
          : null,
      attempt: Number(row.attempt),
      priority: Number(row.priority),
      cancelRequested: row.cancel_requested === true,
      // not failed: a live run may only be slow, and retrying it would spend twice (design 4.5)
      stalled: open && moved !== undefined && now - moved.getTime() > deps.staleAfterMinutes * 60_000,
      stageAt: iso(row.stage_at),
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
    };
  }

  async function detail(id: string) {
    const found = await db.query(`${runSelect} WHERE r.id = $1::bigint AND a.total > 0`, [id]);
    const row = found.rows[0];
    if (!row) throw new EnrichmentError(404, 'RUN_NOT_FOUND');
    const items = await db.query(
      `SELECT w.*, NULLIF(TRIM(p.title), '') AS title
       FROM ${S}.work_item w LEFT JOIN ${schemas.serving}.products p ON p.gtin::text = w.ean
       WHERE w.request_id = $1::bigint ORDER BY w.priority DESC, w.id`,
      [id]
    );
    return { ...runView(row), items: items.rows.map(itemView) };
  }

  /**
   * Cancels what is left of a run (design 4.5): queued items at once (their reservation is released), claimed and
   * running ones are asked to stop (the job checks between stages; credits already spent stay on the item). The Jobs
   * run is cancelled only when no other item of it is still going. Only who asked, or `enrich.cancel.any`.
   */
  async function cancel(
    id: string,
    person: { email: string; id?: string },
    access: Pick<Access, 'capabilities'>,
    reason: string | null = null
  ) {
    const found = await db.query(
      `SELECT lower(requested_by) AS owner FROM ${S}.enrichment_request WHERE id = $1::bigint`,
      [id]
    );
    const owner = found.rows[0]?.owner;
    if (owner === undefined) throw new EnrichmentError(404, 'RUN_NOT_FOUND');
    if (owner !== person.email && !access.capabilities.includes('enrich.cancel.any')) {
      throw new EnrichmentError(403, 'FORBIDDEN', { capability: 'enrich.cancel.any' });
    }
    const at = deps.now().toISOString();
    const result = await withLock(db.pool, `${S}.enrichment-request`, async (client) => {
      // One statement: it locks the open rows of the run (FOR UPDATE), then decides each by the state it holds the lock
      // on: queued -> CANCELLED, claimed or running -> cancel_requested. The job claims with FOR UPDATE SKIP LOCKED
      // and `NOT cancel_requested`, so a row is either claimed before (and then flagged here) or skipped while locked
      // and cancelled here: no claim can slip between two statements and end up neither cancelled nor flagged.
      const changed = await client.query(
        `WITH locked AS (
           SELECT id, state AS was FROM ${S}.work_item
           WHERE request_id = $1::bigint AND state IN ('QUEUED', 'CLAIMED', 'RUNNING')
           ORDER BY id FOR UPDATE
         )
         UPDATE ${S}.work_item w SET
           cancel_requested = CASE WHEN locked.was = 'QUEUED' THEN w.cancel_requested ELSE TRUE END,
           state = CASE WHEN locked.was = 'QUEUED' THEN 'CANCELLED' ELSE w.state END,
           reserved_credits = CASE WHEN locked.was = 'QUEUED' THEN 0 ELSE w.reserved_credits END,
           error_code = CASE WHEN locked.was = 'QUEUED' THEN 'RUN_CANCELLED' ELSE w.error_code END,
           error_params = CASE WHEN locked.was = 'QUEUED' THEN jsonb_build_object('cancelledBy', $2::text) ELSE w.error_params END,
           finished_at = CASE WHEN locked.was = 'QUEUED' THEN $3::timestamptz ELSE w.finished_at END,
           stage_at = CASE WHEN locked.was = 'QUEUED' THEN $3::timestamptz ELSE w.stage_at END
         FROM locked WHERE w.id = locked.id
         RETURNING locked.was AS was, w.job_run_id`,
        [id, person.email, at]
      );
      if (changed.rows.length === 0) throw new EnrichmentError(409, 'RUN_NOT_CANCELLABLE');
      const cancelled = { rows: changed.rows.filter((row) => row.was === 'QUEUED') };
      const asked = { rows: changed.rows.filter((row) => row.was !== 'QUEUED') };
      // written with the cancel, so the trail and the rows can never disagree: who, which run, why
      await client.query(
        `INSERT INTO ${S}.audit_event
           (product_ean, event_type, field_key, after_value, reason, actor, actor_id, actor_type, object_kind, object_id, request_id, created_at)
         VALUES (NULL, 'RUN_CANCEL_REQUESTED', 'enrichment.run', $1, $2, $3, $4, 'PERSON', 'RUN', $5, $5, $6::timestamptz)`,
        [
          JSON.stringify({ cancelled: cancelled.rows.length, stopping: asked.rows.length }),
          reason ?? 'Run cancelled in the app.',
          person.email,
          person.id ?? person.email,
          id,
          at,
        ]
      );
      return {
        cancelled: cancelled.rows.length,
        stopping: asked.rows.length,
        jobRuns: [
          ...new Set(asked.rows.map((row) => Number(row.job_run_id)).filter((n) => Number.isFinite(n) && n > 0)),
        ],
      };
    });
    const stopped: number[] = [];
    for (const jobRunId of result.jobRuns) {
      const left = await db.query(
        `SELECT count(*)::int AS n FROM ${S}.work_item
         WHERE job_run_id = $1 AND state IN ('CLAIMED', 'RUNNING') AND NOT cancel_requested`,
        [jobRunId]
      );
      if (Number(left.rows[0]?.n) !== 0 || !deps.runner) continue;
      // Read the Jobs run first (getRun, read-only). One that is already over has nothing live to stop, so the cancel
      // endpoint is not called, and its task will never close the items: close them here, so a cancel always ends the
      // run instead of waiting for the next sweep. A read error falls through to the cancel call, as before.
      try {
        const over = await deps.runner.run(jobRunId);
        if (!isActive(over.state)) {
          await closeJobRun(db, S, jobRunId, over.state, over.message, at);
          continue;
        }
      } catch (error) {
        console.error('[enrichment] could not read the Jobs run', jobRunId, (error as Error).message);
      }
      try {
        await deps.runner.cancel(jobRunId);
        stopped.push(jobRunId);
      } catch (error) {
        // the flags stay: the job stops each product between stages anyway
        console.error('[enrichment] could not cancel the Jobs run', jobRunId, (error as Error).message);
      }
    }
    return { id, cancelled: result.cancelled, stopping: result.stopping, jobRunsCancelled: stopped };
  }

  /** The products of a run that failed with a code a retry may take again and were not enriched again since. */
  async function retryEans(id: string, codes: Set<string>): Promise<string[]> {
    const run = await db.query(`SELECT 1 AS found FROM ${S}.enrichment_request WHERE id = $1::bigint`, [id]);
    if (run.rows.length === 0) throw new EnrichmentError(404, 'RUN_NOT_FOUND');
    if (codes.size === 0) return [];
    const failed = await db.query(
      `SELECT w.ean FROM ${S}.work_item w
       WHERE w.request_id = $1::bigint AND w.state = 'FAILED' AND w.error_code = ANY($2::text[])
         AND NOT EXISTS (SELECT 1 FROM ${S}.work_item n WHERE n.ean = w.ean AND n.id > w.id)
       ORDER BY w.id`,
      [id, [...codes]]
    );
    return failed.rows.map((row) => String(row.ean));
  }

  return { list, detail, cancel, retryEans };
}

export type Runs = ReturnType<typeof createRuns>;
