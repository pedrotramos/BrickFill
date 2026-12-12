import { useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';

const MeSchema = z.object({
  email: z.string().catch(''),
  roles: z.array(z.string()).catch([]),
  capabilities: z.array(z.string()).optional().catch(undefined),
});

export type BatchAccess =
  | { status: 'loading' }
  /** Who the person is, and whether the server lets them into the batch (`review.batch`: Reviewer with the setting on, or Admin). */
  | { status: 'ready'; email: string; roles: string[]; canBatch: boolean };

/**
 * `GET /api/me`, read for one question: may this person use guarded batch approval. While unknown the screen neither
 * promises nor refuses; when the call fails it does not refuse either (the server enforces it on every route).
 */
export function useBatchAccess(): BatchAccess {
  const [access, setAccess] = useState<BatchAccess>({ status: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    api
      .request('/api/me', MeSchema, { signal: controller.signal, fallbackKey: 'errors:ME_LOAD_FAILED' })
      .then((me) =>
        setAccess({
          status: 'ready',
          email: me.email,
          roles: me.roles,
          canBatch: me.capabilities ? me.capabilities.includes('review.batch') : true,
        })
      )
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          void error;
          setAccess({ status: 'ready', email: '', roles: [], canBatch: true });
        }
      });
    return () => controller.abort();
  }, []);
  return access;
}

/** For the review index: whether to show the entry point at all. Unknown and "no" both hide it. */
export function useCanBatch(): boolean {
  const access = useBatchAccess();
  return access.status === 'ready' && access.canBatch && access.email !== '';
}
