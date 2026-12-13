import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';
import { batchAvailability, type BatchAvailability } from '../../lib/batch';
import { createAccessRefresher, onBatchRefusal } from '../../lib/batch-access';

const MeSchema = z.object({
  email: z.string().catch(''),
  roles: z.array(z.string()).catch([]),
  capabilities: z.array(z.string()).optional().catch(undefined),
  setup: z
    .object({ batchEnabled: z.boolean().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

export interface BatchAccess {
  /** Fails closed: anything but `allowed` shows nothing of the workflow. */
  availability: BatchAvailability;
  email: string;
  roles: string[];
  /** Reads the identity again after a failed read. */
  retry: () => void;
}

/**
 * `GET /api/me`, read for one question: may this person use guarded batch approval. It needs the role, the
 * `review.batch` capability and the workspace switch (`setup.batchEnabled`, which an administrator needs on too).
 * While the answer is unknown, partial or failed it is no: the server refuses the same cases on every route.
 */
export function useBatchAccess({ enabled = true }: { enabled?: boolean } = {}): BatchAccess {
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'failed' }
    | { kind: 'ready'; email: string; roles: string[]; availability: BatchAvailability }
  >({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // the first read, and a manual Retry: a failure here is "failed", which is closed
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    readAccess(controller.signal)
      .then((next) => setState((current) => (same(current, next) ? current : next)))
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: 'failed' });
      });
    return () => controller.abort();
  }, [attempt, enabled]);

  // the switch (or a role) can change under an open page, in both directions: read it again when the tab becomes
  // visible or the window regains focus, every minute while visible, and at once when a batch call is refused. A
  // failed background read leaves what is on screen (the server refuses the same cases on every call, and that
  // refusal reads access again); only the first read fails closed.
  const settled = enabled && state.kind !== 'loading';
  useEffect(() => {
    if (!settled) return;
    const controller = new AbortController();
    const refresher = createAccessRefresher({
      load: async () => {
        const next = await readAccess(controller.signal);
        if (!controller.signal.aborted) setState((current) => (same(current, next) ? current : next));
      },
      isVisible: () => document.visibilityState === 'visible',
      window,
      document,
    });
    refresher.start();
    const stopHearing = onBatchRefusal(() => void refresher.refresh('refused'));
    return () => {
      controller.abort();
      stopHearing();
      refresher.stop();
    };
  }, [settled]);

  const retry = useCallback(() => {
    setState({ kind: 'loading' });
    setAttempt((count) => count + 1);
  }, []);

  if (state.kind === 'ready') {
    return { availability: state.availability, email: state.email, roles: state.roles, retry };
  }
  return { availability: state.kind, email: '', roles: [], retry };
}

type Ready = { kind: 'ready'; email: string; roles: string[]; availability: BatchAvailability };

async function readAccess(signal: AbortSignal): Promise<Ready> {
  const me = await api.request('/api/me', MeSchema, { signal, fallbackKey: 'errors:ME_LOAD_FAILED' });
  return {
    kind: 'ready',
    email: me.email,
    roles: me.roles,
    availability: batchAvailability({
      state: 'ready',
      roles: me.roles,
      capabilities: me.capabilities,
      batchEnabled: me.setup?.batchEnabled,
    }),
  };
}

/** The same answer again: the page does not re-render for it. */
function same(current: { kind: string }, next: Ready): boolean {
  return (
    current.kind === 'ready' &&
    (current as Ready).availability === next.availability &&
    (current as Ready).email === next.email &&
    (current as Ready).roles.join() === next.roles.join()
  );
}

/** For the review index: whether to show the entry point at all. Unknown, failed and "no" all hide it. */
export function useCanBatch(): boolean {
  return useBatchAccess().availability === 'allowed';
}
