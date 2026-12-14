import { WorkspaceClient } from '@databricks/sdk-experimental';
import { ProductEan } from './manual-evidence';

/** Most products one request may enrich when ENRICHMENT_MAX_PRODUCTS is not set. */
export const DEFAULT_MAX_PRODUCTS = 50;
const HARD_MAX_PRODUCTS = 500;

export interface EnrichmentConfig {
  /** Job id of "BrickFill · Enrichment"; null turns the buttons off. */
  jobId: number | null;
  /** Most products one request may enrich (each one spends model tokens and Firecrawl credits). */
  maxProducts: number;
}

// Databricks Apps rejects an env entry without a value, so the bundle passes "none" for an unset one.
const optional = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : null;
};

/** ENRICHMENT_JOB_ID and ENRICHMENT_MAX_PRODUCTS (app bundle variables enrichment_job_id, enrichment_max_products). */
export function readEnrichmentConfig(env: NodeJS.ProcessEnv = process.env): EnrichmentConfig {
  const id = optional(env.ENRICHMENT_JOB_ID);
  const max = Number(optional(env.ENRICHMENT_MAX_PRODUCTS) ?? DEFAULT_MAX_PRODUCTS);
  return {
    jobId: id && /^\d{1,19}$/.test(id) ? Number(id) : null,
    maxProducts: Number.isInteger(max) && max >= 1 ? Math.min(max, HARD_MAX_PRODUCTS) : DEFAULT_MAX_PRODUCTS,
  };
}

export type ParsedEans = { ok: true; eans: string[] } | { ok: false; code: 'INVALID_EAN' | 'ENRICHMENT_TOO_MANY' };

/** The GTINs of a request: every one valid, without repeats, at least one and at most `max`. */
export function parseEnrichmentEans(input: unknown, max: number): ParsedEans {
  if (!Array.isArray(input) || input.length === 0) return { ok: false, code: 'INVALID_EAN' };
  const eans: string[] = [];
  for (const item of input) {
    const parsed = ProductEan.safeParse(item);
    if (!parsed.success) return { ok: false, code: 'INVALID_EAN' };
    if (!eans.includes(parsed.data)) eans.push(parsed.data);
  }
  return eans.length > max ? { ok: false, code: 'ENRICHMENT_TOO_MANY' } : { ok: true, eans };
}

/**
 * Parameters of the job run. `ean` makes the job enrich exactly those products again, ignoring the review queue; the
 * remaining parameters keep the job's own defaults (content settings still come from the Settings screen).
 */
export function jobParameters(eans: string[]): Record<string, string> {
  return { ean: eans.join(';') };
}

/**
 * Parameters of a queue run (design 4.5): the job claims the items the app queued, highest priority first, at most
 * `max_products` of them. No ean list: the queue is the only source, so the limits cannot be bypassed by accident.
 */
export function queueJobParameters(config: EnrichmentConfig): Record<string, string> {
  return { source: 'queue', max_products: String(config.maxProducts) };
}

/** `ENRICHMENT_DISPATCH=off` keeps accepting requests but starts no run (an operator pause); anything else is on. */
export function isDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENRICHMENT_DISPATCH?.trim().toLowerCase() !== 'off';
}

export type EnrichmentRunState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

/** The run states of the Jobs API, reduced to the four the screens tell apart. */
export function runState(lifeCycle: string | undefined, result: string | undefined): EnrichmentRunState {
  if (lifeCycle === 'TERMINATED') return result === 'SUCCESS' ? 'SUCCEEDED' : 'FAILED';
  if (lifeCycle === 'INTERNAL_ERROR' || lifeCycle === 'SKIPPED') return 'FAILED';
  if (lifeCycle === 'RUNNING' || lifeCycle === 'TERMINATING') return 'RUNNING';
  return 'QUEUED';
}

export const isActive = (state: EnrichmentRunState) => state === 'QUEUED' || state === 'RUNNING';

export interface EnrichmentRun {
  state: EnrichmentRunState;
  /** Link to the run in the workspace, when the Jobs API returned it. */
  url: string | null;
  message: string | null;
}

/** What the routes need from the Jobs API (the app's own service principal calls it). */
export interface JobRunner {
  start(jobId: number, parameters: Record<string, string>): Promise<number>;
  run(runId: number): Promise<EnrichmentRun>;
  /** Ids of the runs of the job that are pending or running now. */
  active(jobId: number): Promise<number[]>;
  cancel(runId: number): Promise<void>;
}

export function sdkJobRunner(client: WorkspaceClient = new WorkspaceClient({})): JobRunner {
  return {
    async start(jobId, parameters) {
      const started = await client.jobs.runNow({ job_id: jobId, job_parameters: parameters });
      if (typeof started.run_id !== 'number') throw new Error('The Jobs API returned no run id');
      return started.run_id;
    },
    async run(runId) {
      const run = await client.jobs.getRun({ run_id: runId });
      return {
        state: runState(run.state?.life_cycle_state, run.state?.result_state),
        url: run.run_page_url ?? null,
        message: run.state?.state_message?.slice(0, 500) || null,
      };
    },
    async active(jobId) {
      const ids: number[] = [];
      for await (const run of client.jobs.listRuns({ job_id: jobId, active_only: true })) {
        if (typeof run.run_id === 'number') ids.push(run.run_id);
      }
      return ids;
    },
    async cancel(runId) {
      await client.jobs.cancelRun({ run_id: runId });
    },
  };
}
