import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { ApiError, ensureOk, translateApiError } from './api-errors';
import {
  CreatedRequestSchema,
  PlanSchema,
  readPlanChanges,
  type ConfirmBody,
  type CreatedRequest,
  type Plan,
  type PlanChange,
} from './enrichment-plan';
import { api } from './api/client';

export type EnrichmentState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

/** One request to enrich products, as GET /api/enrichment/requests returns it. */
export interface EnrichmentRequest {
  id: string;
  runId: string | null;
  eans: string[];
  requestedBy: string;
  requestedAt: string | null;
  state: EnrichmentState;
  runUrl: string | null;
  message: string | null;
  source?: string;
  counts?: { total: number; queued: number; running: number; succeeded: number; failed: number; cancelled: number };
}

const RequestSchema: z.ZodType<EnrichmentRequest> = z.object({
  id: z.string(),
  runId: z.string().nullable().catch(null),
  eans: z.array(z.string()).catch([]),
  requestedBy: z.string().catch(''),
  requestedAt: z.string().nullable().catch(null),
  // a state the app has never heard of is read as finished, never as open: it must not hold the polling on
  state: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']).catch('FAILED'),
  runUrl: z.string().nullable().catch(null),
  message: z.string().nullable().catch(null),
  source: z.string().optional().catch(undefined),
  counts: z
    .object({
      total: z.number(),
      queued: z.number(),
      running: z.number(),
      succeeded: z.number(),
      failed: z.number(),
      cancelled: z.number(),
    })
    .optional()
    .catch(undefined),
});

export const EnrichmentRequestsSchema = z.object({ requests: z.array(RequestSchema) });

/** How often the open requests are read again while one is waiting or running. */
export const POLL_MILLISECONDS = 5000;

export const isOpen = (request: Pick<EnrichmentRequest, 'state'>) =>
  request.state === 'QUEUED' || request.state === 'RUNNING';

/** Keep reading only while a request is open: it ends by itself, and a closed list does not change. */
export const shouldPoll = (requests: EnrichmentRequest[]): boolean => requests.some(isOpen);

/** GTINs of every product that has a request waiting or running. */
export function openEans(requests: EnrichmentRequest[]): Set<string> {
  return new Set(requests.filter(isOpen).flatMap((request) => request.eans));
}

/** Requests that were open in `previous` and are finished in `next` (what the screens announce once). */
export function finishedSince(previous: EnrichmentRequest[], next: EnrichmentRequest[]): EnrichmentRequest[] {
  const wasOpen = new Set(previous.filter(isOpen).map((request) => request.id));
  return next.filter((request) => wasOpen.has(request.id) && !isOpen(request));
}

export async function loadEnrichmentRequests(ean?: string, signal?: AbortSignal): Promise<EnrichmentRequest[]> {
  const query = ean ? `?ean=${encodeURIComponent(ean)}` : '';
  return (
    await api.request(`/api/enrichment/requests${query}`, EnrichmentRequestsSchema, {
      signal,
      fallbackKey: 'errors:ENRICHMENT_LOAD_FAILED',
    })
  ).requests;
}

/** What to plan: these products, a scope the server resolves (a category's gaps, the top impact), or a run's retry. */
export type PlanRequest =
  | { kind: 'eans'; eans: string[] }
  | { kind: 'scope'; scope: Record<string, unknown> }
  | { kind: 'retry'; runId: string };

/** A dry run: nothing is queued or spent. Always the first call of the dialog. */
export function requestPlan(request: PlanRequest, signal?: AbortSignal): Promise<Plan> {
  const [url, body] =
    request.kind === 'retry'
      ? ['/api/runs/retry', { runId: request.runId }]
      : ['/api/enrichment/plan', request.kind === 'eans' ? { eans: request.eans } : { scope: request.scope }];
  return api.request(url, PlanSchema, { method: 'POST', body, signal, fallbackKey: 'errors:ENRICHMENT_PLAN_FAILED' });
}

/** The plan changed while it was on screen (409 PLAN_STALE): what moved, and who asked for it, when known. */
export class PlanStaleError extends ApiError {
  readonly changes: PlanChange[];
  readonly by: string | null;

  constructor(message: string, changes: PlanChange[], by: string | null) {
    super(message, 409, 'PLAN_STALE');
    this.name = 'PlanStaleError';
    this.changes = changes;
    this.by = by;
  }
}

/**
 * Confirms a plan: queues the request it stands for. The body is the plan id, the idempotency key and the images
 * choice, so what was shown is what runs; the same key sent again returns the first request instead of a second one.
 */
export async function confirmPlan(body: ConfirmBody, signal?: AbortSignal): Promise<CreatedRequest> {
  const response = await fetch('/api/enrichment/requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    signal,
  });
  if (response.status === 409) {
    const payload = (await response.json().catch(() => ({}))) as {
      code?: unknown;
      error?: unknown;
      conflict?: { changes?: unknown; by?: unknown };
    };
    if (payload.code === 'PLAN_STALE') {
      const by = typeof payload.conflict?.by === 'string' ? payload.conflict.by : null;
      throw new PlanStaleError(
        translateApiError(payload, 'errors:PLAN_STALE'),
        readPlanChanges(payload.conflict?.changes),
        by
      );
    }
    throw new ApiError(
      translateApiError(payload, 'errors:ENRICHMENT_QUEUE_FAILED'),
      409,
      typeof payload.code === 'string' ? payload.code : null
    );
  }
  const ok = await ensureOk(response, 'errors:ENRICHMENT_QUEUE_FAILED');
  const parsed = CreatedRequestSchema.safeParse(await ok.json().catch(() => null));
  if (!parsed.success)
    throw new ApiError(
      translateApiError({ code: 'INVALID_RESPONSE' }, 'errors:INVALID_RESPONSE'),
      ok.status,
      'INVALID_RESPONSE'
    );
  return parsed.data;
}

export interface EnrichmentRequests {
  requests: EnrichmentRequest[];
  /** GTINs being enriched now. */
  open: Set<string>;
  /** Registers a request just started, so the screens show it before the next read. */
  started: (request: EnrichmentRequest) => void;
}

/**
 * The enrichment requests of the last day (of one product when `ean` is given), read again every few seconds while
 * one is open. `onFinished` receives the requests that finished since the previous read.
 */
export function useEnrichmentRequests(
  enabled: boolean,
  { ean, onFinished }: { ean?: string; onFinished?: (finished: EnrichmentRequest[]) => void } = {}
): EnrichmentRequests {
  const [requests, setRequests] = useState<EnrichmentRequest[]>([]);
  const previous = useRef<EnrichmentRequest[]>([]);
  const finished = useRef(onFinished);
  useEffect(() => {
    finished.current = onFinished;
  });

  const apply = useCallback((next: EnrichmentRequest[]) => {
    const done = finishedSince(previous.current, next);
    previous.current = next;
    setRequests(next);
    if (done.length) finished.current?.(done);
  }, []);

  const anyOpen = shouldPoll(requests);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const read = () =>
      loadEnrichmentRequests(ean, controller.signal)
        .then(apply)
        .catch(() => undefined); // a failed read keeps what is on screen; the next one retries
    read();
    if (!anyOpen) return () => controller.abort();
    const timer = window.setInterval(read, POLL_MILLISECONDS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [apply, anyOpen, enabled, ean]);

  const started = useCallback(
    (request: EnrichmentRequest) => apply([request, ...previous.current.filter((item) => item.id !== request.id)]),
    [apply]
  );
  const open = useMemo(() => openEans(requests), [requests]);
  return { requests, open, started };
}
