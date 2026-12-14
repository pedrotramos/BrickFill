import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { z } from 'zod';
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { ArrowRight, CircleCheck, Play } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { BatchEntry } from '../../components/batch/BatchEntry';
import { WorkflowBadge } from '../../components/WorkflowBadge';
import { api } from '../../lib/api/client';
import { errorText } from '../../lib/api-errors';
import {
  createQueueContext,
  loadQueueContext,
  loadReviewQueue,
  saveQueueContext,
  sessionQueueStorage,
  type QueueItem,
  type QueueSort,
} from '../../lib/review-queue';

const SummarySchema = z.object({
  total: z.number().catch(0),
  resume: z
    .object({
      ean: z.string(),
      title: z.string().nullable().catch(null),
      position: z.number().catch(1),
      total: z.number().catch(1),
    })
    .nullable()
    .catch(null),
});
type Summary = z.infer<typeof SummarySchema>;

const LIST_LIMIT = 25;

/**
 * The review queue (ui-spec §4.5.1): one filled button to start (Spotify's play), where to continue, and the first
 * products of the queue. Starting takes a snapshot of the queue and opens its first product; the workstation walks it.
 */
export function ReviewIndexPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [queue, setQueue] = useState<{ items: QueueItem[]; total: number; sort: QueueSort } | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    loadReviewQueue('impact')
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setError(null);
        setQueue(loaded);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure, 'errors:LAKEBASE_QUERY_FAILED'));
      });
    api
      .request('/api/review/queue/summary', SummarySchema, {
        signal: controller.signal,
        fallbackKey: 'errors:REVIEW_LOAD_FAILED',
      })
      .then(setSummary)
      .catch(() => undefined);
    return () => controller.abort();
  }, [attempt]);

  const start = (firstEan?: string) => {
    if (!queue) return;
    // a new session: the order of this moment, nothing decided yet
    const context = createQueueContext(queue.items, { sort: queue.sort });
    saveQueueContext(sessionQueueStorage(), context);
    const target = firstEan ?? context.eans[0];
    if (target) void navigate(`/review/${encodeURIComponent(target)}?queue=${queue.sort}`);
  };

  const resume = summary?.resume ?? null;
  const reviewedHere = loadQueueContext(sessionQueueStorage())?.done.length ?? 0;
  const total = queue?.total ?? 0;

  if (error) {
    return (
      <div className="mx-auto w-full max-w-5xl">
        <Empty className="border" data-testid="review-error">
          <EmptyHeader>
            <EmptyTitle>{t('review:index.loadFailed')}</EmptyTitle>
            <EmptyDescription>{error}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              onClick={() => {
                setError(null);
                setAttempt((count) => count + 1);
              }}
            >
              {t('common:actions.retry')}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6" data-testid="page-review">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-[1.375rem] leading-7 font-semibold">{t('review:index.title')}</h1>
          <p className="text-sm text-muted-foreground" data-testid="review-summary">
            {queue
              ? total > 0
                ? t('review:index.summary', {
                    count: total,
                    order: t(queue.sort === 'impact' ? 'review:index.byImpact' : 'review:index.byTitle'),
                  })
                : t('review:index.nothingWaiting')
              : t('review:loading')}
          </p>
        </div>
        <Button
          className="touch-min"
          data-testid="review-start"
          disabled={!queue || queue.items.length === 0}
          size="lg"
          onClick={() => start()}
        >
          <Play aria-hidden className="mr-2 h-4 w-4" />
          {t('review:index.start')}
        </Button>
      </div>

      {resume ? (
        <section
          aria-label={t('review:index.resumeTitle')}
          className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card px-5 py-4"
          data-testid="review-resume"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-muted-foreground">{t('review:index.resumeTitle')}</p>
            <p className="text-base font-semibold break-words [font-family:var(--font-content)]">
              {resume.title ?? resume.ean}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('review:queue.position', { index: resume.position, total: resume.total })}
            </p>
          </div>
          <Button asChild className="touch-min" variant="outline">
            <Link data-testid="review-continue" to={`/review/${encodeURIComponent(resume.ean)}`}>
              {t('review:index.continue')}
              <ArrowRight aria-hidden className="ml-2 h-4 w-4" />
            </Link>
          </Button>
        </section>
      ) : null}

      <BatchEntry />

      {!queue ? (
        <div className="space-y-2" role="status">
          <span className="sr-only">{t('review:loading')}</span>
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton className="h-14" key={index} />
          ))}
        </div>
      ) : queue.items.length === 0 ? (
        <Empty className="border" data-testid="review-empty">
          <EmptyHeader>
            <CircleCheck aria-hidden className="mx-auto mb-2 h-6 w-6 text-success" />
            <EmptyTitle>{t('review:index.emptyTitle')}</EmptyTitle>
            <EmptyDescription>
              {reviewedHere > 0
                ? t('review:index.emptyReviewed', { count: reviewedHere })
                : t('review:index.emptyDescription')}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center">
            <Button asChild variant="outline">
              <Link to="/catalog">{t('review:index.openCatalog')}</Link>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <section aria-labelledby="review-up-next" className="space-y-2">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm font-semibold" id="review-up-next">
              {t('review:index.upNext')}
            </h2>
            <Link
              className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              to="/catalog?tab=review"
            >
              {t('review:index.openInCatalog')}
            </Link>
          </div>
          <ol className="divide-y overflow-hidden rounded-lg border bg-card" data-testid="review-list">
            {queue.items.slice(0, LIST_LIMIT).map((item, index) => (
              <li key={item.ean}>
                <button
                  className="touch-min grid w-full grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  data-testid={`review-item-${item.ean}`}
                  type="button"
                  onClick={() => start(item.ean)}
                >
                  <span className="text-sm text-muted-foreground tabular-nums">{index + 1}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium" data-truncate>
                      {item.title || item.ean}
                    </span>
                    <span className="block text-xs text-muted-foreground tabular-nums">{item.ean}</span>
                  </span>
                  {item.state ? <WorkflowBadge state={item.state} /> : null}
                </button>
              </li>
            ))}
          </ol>
          {queue.items.length > LIST_LIMIT ? (
            <p className="text-xs text-muted-foreground">
              {t('review:index.andMore', { count: queue.items.length - LIST_LIMIT })}
            </p>
          ) : null}
        </section>
      )}
    </div>
  );
}
