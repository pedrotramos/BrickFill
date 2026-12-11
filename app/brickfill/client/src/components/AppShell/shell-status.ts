import { useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from '../../lib/api/client';
import { isOpen, useEnrichmentRequests } from '../../lib/enrichment';

/*
 * What the shell shows about the work: the Review count, the Runs live dot and the resume chip. Every number comes
 * from the server; the shell never counts states itself. Until the queue endpoint exists (engineering, ui-spec §8)
 * the count and the chip stay hidden.
 */

const ResumeSchema = z.object({
  ean: z.string().min(1),
  title: z.string().nullable().optional(),
  position: z.number().int().positive(),
  total: z.number().int().positive(),
});

export const ReviewQueueSummarySchema = z.object({
  /** Products in AWAITING_REVIEW, IN_REVIEW or REOPENED for me or nobody. */
  total: z.number().int().nonnegative().optional().catch(undefined),
  resume: ResumeSchema.nullable().optional().catch(null),
});

export type ReviewQueueSummary = z.infer<typeof ReviewQueueSummarySchema>;
export type Resume = z.infer<typeof ResumeSchema>;

/** How often the Review count is read again while the app is open. */
const QUEUE_POLL_MILLISECONDS = 60_000;

export function useShellStatus(pathname: string) {
  const { requests } = useEnrichmentRequests(true);
  const liveRuns = requests.filter(isOpen).length;
  const [queue, setQueue] = useState<ReviewQueueSummary | null>(null);
  const [queueAvailable, setQueueAvailable] = useState(true);

  useEffect(() => {
    if (!queueAvailable) return;
    const controller = new AbortController();
    const read = () =>
      api
        .request('/api/review/queue/summary', ReviewQueueSummarySchema, {
          signal: controller.signal,
          fallbackKey: 'errors:INTERNAL_ERROR',
        })
        .then(setQueue)
        .catch((error: unknown) => {
          // not deployed yet (404) or not allowed: stop asking; other failures keep what is on screen
          const status = (error as { status?: number }).status;
          if (status === 404 || status === 403) setQueueAvailable(false);
        });
    void read();
    const timer = window.setInterval(() => void read(), QUEUE_POLL_MILLISECONDS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
    // read again on navigation: a decision on the workstation changes the count
  }, [pathname, queueAvailable]);

  return {
    reviewCount: queue?.total ?? null,
    resume: queue?.resume ?? null,
    liveRuns,
  };
}
