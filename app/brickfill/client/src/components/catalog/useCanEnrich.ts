import { useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';

const MeSchema = z.object({ capabilities: z.array(z.string()).optional().catch(undefined) });

/**
 * Whether the signed-in person may start an enrichment (`enrich.request`, the Requester role). `null` while unknown:
 * the screen then neither promises nor refuses. The server enforces it either way.
 */
export function useCanEnrich(): boolean | null {
  const [can, setCan] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api
      .request('/api/me', MeSchema, { signal: controller.signal, fallbackKey: 'errors:ME_LOAD_FAILED' })
      .then((me) => setCan(me.capabilities ? me.capabilities.includes('enrich.request') : null))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  return can;
}
