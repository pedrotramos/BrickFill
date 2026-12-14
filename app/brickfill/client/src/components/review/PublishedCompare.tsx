import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { GitCompare, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { PublishedDiff } from '../../lib/decision';
import { formatDate } from '../../lib/formatters';
import type { Workflow } from '../../lib/workflow';

/**
 * Why the product is back in the queue: a reopened product keeps its published version live, and says so (ui-spec
 * §3.2). `Compare with published` (C) opens the list of what changed since.
 */
export function ReopenedBanner({
  workflow,
  onCompare,
  comparing,
}: {
  workflow: Workflow;
  onCompare: () => void;
  comparing: boolean;
}) {
  const { t } = useTranslation();
  const since = workflow.since ? formatDate(workflow.since) : null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-dashed border-warning bg-warning-soft px-4 py-3 text-warning"
      data-testid="reopened-banner"
      role="status"
    >
      <RotateCcw aria-hidden className="h-4 w-4 shrink-0" />
      <p className="min-w-0 flex-1 basis-64 text-sm">
        <span className="font-semibold">
          {since ? t('review:reopened.title', { date: since }) : t('review:reopened.titleUndated')}
        </span>{' '}
        {t('review:reopened.stillLive')}
      </p>
      <Button
        aria-keyshortcuts="C"
        aria-pressed={comparing}
        className="touch-min bg-background text-foreground"
        data-testid="reopened-compare"
        size="sm"
        variant="outline"
        onClick={onCompare}
      >
        <GitCompare aria-hidden className="mr-1.5 h-4 w-4" />
        {t('review:compare.action')}
      </Button>
    </div>
  );
}

/**
 * What changed since the published version, one line per attribute: before struck through and after underlined, each
 * with a sign and an icon (never colour alone). Texts of the product are not in the diff the server serves.
 */
export function PublishedCompare({
  diff,
  loading,
  error,
  attributeName,
  onClose,
}: {
  diff: PublishedDiff | null;
  loading: boolean;
  error: string | null;
  attributeName: (code: string) => string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section aria-labelledby="compare-title" className="rounded-lg border bg-card" data-testid="published-compare">
      <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5">
        <h2 className="text-sm font-semibold" id="compare-title">
          {t('review:compare.title')}
          {diff?.publishedAt ? (
            <span className="ml-2 font-normal text-muted-foreground">
              {t('review:compare.publishedOn', { date: formatDate(diff.publishedAt) })}
            </span>
          ) : null}
        </h2>
        <Button
          aria-label={t('review:compare.close')}
          className="touch-min size-8"
          size="icon"
          title={t('review:compare.close')}
          variant="ghost"
          onClick={onClose}
        >
          <X aria-hidden className="h-4 w-4" />
        </Button>
      </div>
      <div className="max-h-56 overflow-y-auto px-4 py-3">
        {loading && !diff ? (
          <div role="status">
            <span className="sr-only">{t('review:loading')}</span>
            <Skeleton className="h-10" />
          </div>
        ) : error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : !diff?.publishedRunId ? (
          <p className="text-sm text-muted-foreground">{t('review:compare.notPublished')}</p>
        ) : (
          <>
            {diff.runChanged ? (
              <p className="mb-2 text-sm text-muted-foreground">{t('review:compare.newEnrichment')}</p>
            ) : null}
            {diff.changes.length ? (
              <ul className="divide-y">
                {diff.changes.map((change) => (
                  <li
                    className="grid gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[10rem_minmax(0,1fr)]"
                    key={change.attribute}
                  >
                    <span className="font-medium">{attributeName(change.attribute)}</span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex items-start gap-1.5 text-muted-foreground line-through">
                        <Minus aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="sr-only">{t('review:compare.removed')}</span>
                        {change.before ?? t('review:attributes.noValue')}
                      </span>
                      <span className="flex items-start gap-1.5 font-semibold underline decoration-success decoration-2 underline-offset-4">
                        <Plus aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
                        <span className="sr-only">{t('review:compare.added')}</span>
                        {change.after ?? t('review:attributes.noValue')}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground" data-testid="compare-empty">
                {t('review:compare.noChanges')}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
