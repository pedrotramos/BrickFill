import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ensureOk } from './api-errors';

export type EnrichmentState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

/** One request to enrich products, as GET/POST /api/enrichment/requests return it. */
export interface EnrichmentRequest {
  id: string;
  runId: string;
  eans: string[];
  requestedBy: string;
  requestedAt: string | null;
  state: EnrichmentState;
  runUrl: string | null;
  message: string | null;
}

/** How often the open requests are read again while one is waiting or running. */
export const POLL_MILLISECONDS = 5000;

export const isOpen = (request: Pick<EnrichmentRequest, 'state'>) =>
  request.state === 'QUEUED' || request.state === 'RUNNING';

/** GTINs of every product that has a request waiting or running. */
export function openEans(requests: EnrichmentRequest[]): Set<string> {
  return new Set(requests.filter(isOpen).flatMap((request) => request.eans));
}

/** Requests that were open in `previous` and are finished in `next` (what the screens announce once). */
export function finishedSince(previous: EnrichmentRequest[], next: EnrichmentRequest[]): EnrichmentRequest[] {
  const wasOpen = new Set(previous.filter(isOpen).map((request) => request.id));
  return next.filter((request) => wasOpen.has(request.id) && !isOpen(request));
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function loadEnrichmentRequests(ean?: string, signal?: AbortSignal): Promise<EnrichmentRequest[]> {
  const query = ean ? `?ean=${encodeURIComponent(ean)}` : '';
  const response = await ensureOk(
    await fetch(`/api/enrichment/requests${query}`, { signal }),
    'errors:ENRICHMENT_LOAD_FAILED'
  );
  return ((await response.json()) as { requests: EnrichmentRequest[] }).requests;
}

export async function requestEnrichment(eans: string[]): Promise<EnrichmentRequest> {
  const response = await ensureOk(
    await fetch('/api/enrichment/requests', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ eans }) }),
    'errors:ENRICHMENT_START_FAILED'
  );
  return (await response.json()) as EnrichmentRequest;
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

  const anyOpen = requests.some(isOpen);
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
