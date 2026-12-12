import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError, errorText } from '../../lib/api-errors';
import {
  browserBatchStorage,
  forgetBatch,
  parseBatchId,
  recallBatch,
  rememberBatch,
  type Batch,
  type Dropped,
  type Eligibility,
  type LockReason,
} from '../../lib/batch';
import { cancelBatch, drawBatch, readBatch, readEligibility, releaseBatch, type Released } from '../../lib/batch-api';

/** What stood in the way of the last release attempt: nothing was approved. */
export type ReleaseNotice =
  | { kind: 'changed'; dropped: Dropped[] }
  | { kind: 'too_small' }
  | { kind: 'locked'; reason: LockReason }
  | { kind: 'closed' };

type Load<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

export type Busy = 'draw' | 'cancel' | 'release' | null;

/**
 * The whole of the batch screen's state: which category, which batch (from the address, else the one the person was
 * judging), what the server says about each, and the three things a person can do. The page never holds a list of
 * products: only the category, the batch id and the numbers the server sent.
 */
export function useBatchFlow() {
  const [params, setParams] = useSearchParams();
  const storage = useMemo(() => browserBatchStorage(), []);
  const [initialId] = useState(() => parseBatchId(params.get('batch')) ?? recallBatch(storage));
  const [batchId, setBatchId] = useState<string | null>(initialId);
  const category = params.get('category');
  const [batch, setBatch] = useState<Load<Batch>>(initialId ? { status: 'loading' } : { status: 'idle' });
  const [eligibility, setEligibility] = useState<Load<Eligibility>>({ status: 'idle' });
  const [busy, setBusy] = useState<Busy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resumed, setResumed] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [released, setReleased] = useState<Released | null>(null);
  const [notice, setNotice] = useState<ReleaseNotice | null>(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = batch.status === 'ready' && (batch.data.state === 'SAMPLING' || batch.data.state === 'BLOCKED');
  const openBatch = open ? batch.data : null;

  /** The address names the batch and category in view, so a reload or a shared link lands in the same place. */
  const point = useCallback(
    (next: { category?: string | null; batch?: string | null }) => {
      setParams(
        (current) => {
          const copy = new URLSearchParams(current);
          for (const [key, value] of Object.entries(next)) {
            if (value) copy.set(key, value);
            else copy.delete(key);
          }
          return copy;
        },
        { replace: true }
      );
    },
    [setParams]
  );

  // the batch in hand
  useEffect(() => {
    if (!batchId) return;
    const controller = new AbortController();
    readBatch(batchId, { signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted) return;
        if (loaded.state === 'CANCELLED' || (loaded.state === 'RELEASED' && !params.get('batch'))) {
          // a batch that is over is not "where I was": start fresh in its category
          forgetBatch(storage);
          setBatchId(null);
          setBatch({ status: 'idle' });
          point({ batch: null, category: loaded.categoryId });
          return;
        }
        setBatch({ status: 'ready', data: loaded });
        if (loaded.state === 'RELEASED') forgetBatch(storage);
        else {
          rememberBatch(storage, loaded.id);
          if (params.get('batch') !== loaded.id || params.get('category') !== loaded.categoryId) {
            point({ batch: loaded.id, category: loaded.categoryId });
          }
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.code === 'BATCH_NOT_FOUND' || error.code === 'INVALID_BATCH')) {
          forgetBatch(storage);
          setBatchId(null);
          setBatch({ status: 'idle' });
          point({ batch: null });
          return;
        }
        setBatch({ status: 'error', message: errorText(error, 'errors:BATCH_FAILED') });
      });
    return () => controller.abort();
    // `params` is read for the address only; the batch is reloaded when its id changes or the person retries
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId, attempt]);

  // what a batch drawn now would hold, while no batch is open
  const lookAt = open || released ? null : category;
  useEffect(() => {
    if (!lookAt) {
      setEligibility({ status: 'idle' });
      return;
    }
    if (batchId && batch.status === 'loading') return;
    const controller = new AbortController();
    setEligibility({ status: 'loading' });
    readEligibility(lookAt, { signal: controller.signal })
      .then((data) => !controller.signal.aborted && setEligibility({ status: 'ready', data }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setEligibility({ status: 'error', message: errorText(error, 'errors:BATCH_FAILED') });
        }
      });
    return () => controller.abort();
  }, [lookAt, batchId, batch.status, attempt]);

  const chooseCategory = useCallback(
    (next: string | null) => {
      setCancelled(false);
      setNotice(null);
      setActionError(null);
      point({ category: next, batch: null });
    },
    [point]
  );

  const adopt = useCallback(
    (next: Batch, options: { resumed?: boolean } = {}) => {
      setBatch({ status: 'ready', data: next });
      setBatchId(next.id);
      rememberBatch(storage, next.id);
      point({ batch: next.id, category: next.categoryId });
      setResumed(options.resumed ?? false);
    },
    [point, storage]
  );

  const draw = useCallback(async () => {
    if (!category || busy) return;
    setBusy('draw');
    setActionError(null);
    setCancelled(false);
    setNotice(null);
    try {
      const drawn = await drawBatch(category);
      if (!mounted.current) return;
      if (drawn.kind === 'empty') setAttempt((count) => count + 1);
      else adopt(drawn.batch, { resumed: drawn.kind === 'reused' && drawn.batch.sample.some((item) => item.verdict) });
    } catch (error) {
      if (mounted.current) setActionError(errorText(error, 'errors:BATCH_FAILED'));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [adopt, busy, category]);

  const cancel = useCallback(async () => {
    if (!openBatch || busy) return;
    setBusy('cancel');
    setActionError(null);
    try {
      const done = await cancelBatch(openBatch.id);
      if (!mounted.current) return;
      forgetBatch(storage);
      setBatchId(null);
      setBatch({ status: 'idle' });
      setNotice(null);
      setCancelled(true);
      point({ batch: null, category: done.categoryId });
    } catch (error) {
      if (mounted.current) setActionError(errorText(error, 'errors:BATCH_FAILED'));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [busy, openBatch, point, storage]);

  const refresh = useCallback(async (id: string) => {
    const latest = await readBatch(id);
    if (mounted.current) setBatch({ status: 'ready', data: latest });
    return latest;
  }, []);

  const release = useCallback(async (): Promise<boolean> => {
    if (!openBatch || busy) return false;
    setBusy('release');
    setActionError(null);
    setNotice(null);
    try {
      const outcome = await releaseBatch(openBatch.id, openBatch.eligibilityHash);
      if (!mounted.current) return false;
      if (outcome.kind === 'released') {
        forgetBatch(storage);
        setReleased(outcome);
        await refresh(openBatch.id).catch(() => undefined);
        return true;
      }
      // nothing was approved: read the batch again (the server updated its hash and size) and say what happened
      await refresh(openBatch.id).catch(() => undefined);
      if (outcome.kind === 'changed') setNotice({ kind: 'changed', dropped: outcome.dropped });
      else if (outcome.kind === 'too_small') setNotice({ kind: 'too_small' });
      else if (outcome.kind === 'locked') setNotice({ kind: 'locked', reason: outcome.reason });
      else setNotice({ kind: 'closed' });
      return false;
    } catch (error) {
      if (mounted.current) setActionError(errorText(error, 'errors:BATCH_FAILED'));
      return false;
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [busy, openBatch, refresh, storage]);

  /** "Draw a new batch" when the sample no longer covers this one: cancel it, draw the category again. */
  const redraw = useCallback(async () => {
    if (!openBatch || busy) return;
    setBusy('draw');
    setActionError(null);
    setNotice(null);
    try {
      await cancelBatch(openBatch.id);
      const drawn = await drawBatch(openBatch.categoryId);
      if (!mounted.current) return;
      if (drawn.kind === 'empty') {
        forgetBatch(storage);
        setBatchId(null);
        setBatch({ status: 'idle' });
        point({ batch: null, category: openBatch.categoryId });
      } else adopt(drawn.batch);
    } catch (error) {
      if (mounted.current) setActionError(errorText(error, 'errors:BATCH_FAILED'));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [adopt, busy, openBatch, point, storage]);

  const startOver = useCallback(() => {
    setReleased(null);
    setBatch({ status: 'idle' });
    setBatchId(null);
    setNotice(null);
    point({ batch: null });
  }, [point]);

  return {
    category,
    batch,
    openBatch,
    eligibility,
    busy,
    actionError,
    resumed,
    cancelled,
    released,
    notice,
    chooseCategory,
    draw,
    cancel,
    release,
    redraw,
    startOver,
    retry: () => setAttempt((count) => count + 1),
    dismissNotice: () => setNotice(null),
  };
}

export type BatchFlow = ReturnType<typeof useBatchFlow>;
