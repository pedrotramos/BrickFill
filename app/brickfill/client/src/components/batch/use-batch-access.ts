import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';
import { batchAvailability, type BatchAvailability } from '../../lib/batch';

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
export function useBatchAccess(): BatchAccess {
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'failed' }
    | { kind: 'ready'; email: string; roles: string[]; availability: BatchAvailability }
  >({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api
      .request('/api/me', MeSchema, { signal: controller.signal, fallbackKey: 'errors:ME_LOAD_FAILED' })
      .then((me) =>
        setState({
          kind: 'ready',
          email: me.email,
          roles: me.roles,
          availability: batchAvailability({
            state: 'ready',
            roles: me.roles,
            capabilities: me.capabilities,
            batchEnabled: me.setup?.batchEnabled,
          }),
        })
      )
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: 'failed' });
      });
    return () => controller.abort();
  }, [attempt]);

  const retry = useCallback(() => {
    setState({ kind: 'loading' });
    setAttempt((count) => count + 1);
  }, []);

  if (state.kind === 'ready') {
    return { availability: state.availability, email: state.email, roles: state.roles, retry };
  }
  return { availability: state.kind, email: '', roles: [], retry };
}

/** For the review index: whether to show the entry point at all. Unknown, failed and "no" all hide it. */
export function useCanBatch(): boolean {
  return useBatchAccess().availability === 'allowed';
}
