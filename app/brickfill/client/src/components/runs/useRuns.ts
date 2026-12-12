import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';
import { POLL_MILLISECONDS } from '../../lib/enrichment';
import {
  RunDetailSchema,
  RunListSchema,
  finishedRuns,
  hasOpenRun,
  isRunOpen,
  type Run,
  type RunDetail,
} from '../../lib/runs';

/** How far back the list reads: the screen shows the last 24 hours and offers the rest behind "Load older". */
const WINDOW_DAYS = 30;

/** Runs whose products are read to group the exceptions: the open ones and the most recent with failures. */
const MAX_DETAILS = 8;

export interface RunsData {
  runs: Run[];
  details: Map<string, RunDetail>;
  loading: boolean;
  error: string | null;
  /** Runs that finished since the screen was opened, newest first, each announced once. */
  finished: Run[];
  refresh: () => void;
  dismissFinished: () => void;
}

/**
 * The runs of the last week and the products of the ones that matter. It reads again every few seconds only while a
 * run is open (Zeigarnik: the tracker moves by itself), and stops when nothing is.
 */
export function useRuns(): RunsData {
  const [runs, setRuns] = useState<Run[]>([]);
  const [details, setDetails] = useState<Map<string, RunDetail>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState<Run[]>([]);
  const previous = useRef<Run[] | null>(null);
  const cache = useRef(new Map<string, RunDetail>());
  const [tick, setTick] = useState(0);

  const read = useCallback(async (signal: AbortSignal) => {
    try {
      const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();
      const list = (
        await api.request(`/api/runs?since=${encodeURIComponent(since)}`, RunListSchema, {
          signal,
          fallbackKey: 'errors:RUNS_LOAD_FAILED',
        })
      ).runs;
      const done = previous.current ? finishedRuns(previous.current, list) : [];
      previous.current = list;
      setRuns(list);
      setError(null);
      if (done.length) setFinished((current) => [...done, ...current]);
      const justDone = new Set(done.map((run) => run.id));
      const wanted = list.filter((run) => isRunOpen(run) || run.counts.failed > 0).slice(0, MAX_DETAILS);
      await Promise.all(
        wanted
          .filter((run) => isRunOpen(run) || justDone.has(run.id) || !cache.current.has(run.id))
          .map(async (run) => {
            try {
              const detail = await api.request(`/api/runs/${encodeURIComponent(run.id)}`, RunDetailSchema, {
                signal,
                fallbackKey: 'errors:RUNS_LOAD_FAILED',
              });
              cache.current.set(run.id, detail);
            } catch {
              // the list is still right; a missing detail only leaves the tracker without stages for now
            }
          })
      );
      if (!signal.aborted) setDetails(new Map(cache.current));
    } catch (caught) {
      if (signal.aborted) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  const open = hasOpenRun(runs);
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal);
    if (!open) return () => controller.abort();
    const timer = window.setInterval(() => void read(controller.signal), POLL_MILLISECONDS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [read, open, tick]);

  return {
    runs,
    details,
    loading,
    error,
    finished,
    refresh: () => setTick((value) => value + 1),
    dismissFinished: () => setFinished([]),
  };
}

const CancelledSchema = z.object({
  cancelled: z.number().catch(0),
  stopping: z.number().catch(0),
});

export function cancelRun(id: string) {
  return api.request(`/api/runs/${encodeURIComponent(id)}/cancel`, CancelledSchema, {
    method: 'POST',
    body: {},
    fallbackKey: 'errors:RUN_CANCEL_FAILED',
  });
}

export interface RunDetailData {
  detail: RunDetail | null;
  loading: boolean;
  /** HTTP status of the failed read (404 = no such run), or null. */
  failure: { status: number | null; message: string } | null;
  refresh: () => void;
}

/** One run with its products; read again while it is open. */
export function useRunDetail(id: string): RunDetailData {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<RunDetailData['failure']>(null);
  const [tick, setTick] = useState(0);
  const open = detail !== null && isRunOpen(detail);

  useEffect(() => {
    const controller = new AbortController();
    const read = () =>
      api
        .request(`/api/runs/${encodeURIComponent(id)}`, RunDetailSchema, {
          signal: controller.signal,
          fallbackKey: 'errors:RUNS_LOAD_FAILED',
        })
        .then((next) => {
          setDetail(next);
          setFailure(null);
        })
        .catch((caught: unknown) => {
          if (controller.signal.aborted) return;
          setFailure({
            status: (caught as { status?: number }).status ?? null,
            message: caught instanceof Error ? caught.message : String(caught),
          });
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    void read();
    if (!open) return () => controller.abort();
    const timer = window.setInterval(() => void read(), POLL_MILLISECONDS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [id, open, tick]);

  return { detail, loading, failure, refresh: () => setTick((value) => value + 1) };
}
