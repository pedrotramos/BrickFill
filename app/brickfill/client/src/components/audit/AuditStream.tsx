import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  Spinner,
} from '@databricks/appkit-ui/react';
import { AlertCircle, History } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { useDelayedFlag } from '../catalog/useDelayedFlag';
import { AuditEventRow } from './AuditEventRow';
import { groupByDay, dayLabel } from './format';
import type { AuditStream as Stream } from './use-audit-stream';

function Loading() {
  return (
    <div aria-hidden className="space-y-px overflow-hidden rounded-lg border" data-testid="audit-loading">
      {Array.from({ length: 6 }, (_, index) => (
        <div className="flex items-start gap-3 bg-card px-4 py-3" key={index}>
          <Skeleton className="h-8 w-8 rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The events, grouped by day, newest first: a skeleton after 150 ms, the first page, then "Show older events" by cursor
 * (a failed page keeps what is shown). Empty and failed states say what happened and what to do.
 */
export function AuditStream({
  stream,
  filtered,
  language,
  onClear,
  onRetry,
}: {
  stream: Stream;
  filtered: boolean;
  language: string;
  onClear: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const slow = useDelayedFlag(stream.status === 'loading');
  const now = new Date();

  if (stream.status === 'loading') return slow ? <Loading /> : <div className="min-h-40" />;
  if (stream.status === 'error') {
    return (
      <Alert data-testid="audit-error" variant="destructive">
        <AlertCircle aria-hidden className="h-4 w-4" />
        <AlertTitle>{t('audit:loadError')}</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-3">
          {stream.error?.message}
          <Button size="sm" type="button" variant="outline" onClick={onRetry}>
            {t('audit:retry')}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (stream.events.length === 0) {
    return (
      <Empty className="border border-dashed py-12" data-testid="audit-empty">
        <EmptyHeader>
          <History aria-hidden className="mb-2 h-8 w-8 text-muted-foreground" />
          <EmptyTitle>{filtered ? t('audit:empty.title') : t('audit:empty.none')}</EmptyTitle>
          <EmptyDescription>
            {filtered ? t('audit:empty.description') : t('audit:empty.noneDescription')}
          </EmptyDescription>
        </EmptyHeader>
        {filtered ? (
          <Button data-testid="audit-empty-clear" type="button" variant="outline" onClick={onClear}>
            {t('audit:empty.clear')}
          </Button>
        ) : null}
      </Empty>
    );
  }

  return (
    <div className="space-y-5" data-testid="audit-stream">
      {groupByDay(stream.events).map((group) => (
        <section aria-labelledby={`day-${group.key}`} key={group.key}>
          <h2 className="mb-2 text-xs font-medium text-muted-foreground first-letter:uppercase" id={`day-${group.key}`}>
            {dayLabel(group.at, now, language)}
          </h2>
          <ul className="divide-y overflow-hidden rounded-lg border">
            {group.events.map((event) => (
              <AuditEventRow event={event} key={event.id} language={language} now={now} />
            ))}
          </ul>
        </section>
      ))}
      <div className="flex flex-col items-center gap-2 pt-1" data-testid="audit-more">
        {stream.nextCursor ? (
          <Button
            data-testid="audit-load-more"
            disabled={stream.more === 'loading'}
            type="button"
            variant="outline"
            onClick={stream.loadMore}
          >
            {stream.more === 'loading' ? <Spinner className="mr-2 h-4 w-4" /> : null}
            {stream.more === 'loading' ? t('audit:loadingMore') : t('audit:loadMore')}
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">{t('audit:end')}</p>
        )}
        {stream.more === 'error' ? (
          <p className="text-sm text-destructive" role="alert">
            {t('audit:moreError')}
          </p>
        ) : null}
      </div>
    </div>
  );
}
