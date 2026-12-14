import { useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from './api/client';

/*
 * What the signed-in person may do, from GET /api/me (the same capability list the shell and the catalog read). The
 * server enforces every one of these; the screens only avoid offering what can never work for this person: no
 * disabled ghost, no tooltip, the control is simply not there.
 */

export const MeSchema = z.object({
  email: z.string().catch(''),
  capabilities: z.array(z.string()).catch([]),
});

export type Me = z.infer<typeof MeSchema>;

export const canEnrich = (me: Me | null): boolean => me?.capabilities.includes('enrich.request') === true;

/** A retry spends credits like any enrichment: same capability. */
export const canRetry = canEnrich;

/** The person who asked for a run, or anybody with `enrich.cancel.any`; both need to be able to enrich at all. */
export function canCancelRun(me: Me | null, requestedBy: string): boolean {
  if (!me || !canEnrich(me)) return false;
  return me.capabilities.includes('enrich.cancel.any') || me.email.toLowerCase() === requestedBy.toLowerCase();
}

let shared: Promise<Me> | null = null;

/**
 * One read of /api/me for the whole session, shared by every component that asks (reads are rate limited, and the
 * workstation's own budget of reads is tested). Roles change rarely; a reload reads them again.
 */
export function loadMe(): Promise<Me> {
  if (!shared) {
    const promise = api.request('/api/me', MeSchema, { fallbackKey: 'errors:ME_LOAD_FAILED' });
    promise.catch(() => {
      if (shared === promise) shared = null;
    });
    shared = promise;
  }
  return shared;
}

/** The signed-in person; `null` until known (or when it cannot be read): then nothing is offered. */
export function useMe(): Me | null {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    let live = true;
    loadMe()
      .then((value) => live && setMe(value))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return me;
}
