import { Link } from 'react-router';
import { Button, Kbd } from '@databricks/appkit-ui/react';
import { ChevronLeft, ChevronRight, ListChecks } from 'lucide-react';
import { useTranslation } from '../../i18n/react';

export interface QueueProgress {
  index: number;
  total: number;
  reviewed: number;
}

/**
 * "Queue 4 of 48" with a thin bar (Goal-Gradient) and the two walking buttons. The position is announced politely;
 * the buttons carry their key in the title (`[` and `]`). Outside the queue (a product opened from the catalog) it says
 * so and offers the queue instead of a position that would be false.
 */
export function QueueBar({
  progress,
  previous,
  next,
  onPrevious,
  onNext,
}: {
  progress: QueueProgress | null;
  previous: string | null;
  next: string | null;
  onPrevious: () => void;
  onNext: () => void;
}) {
  const { t } = useTranslation();
  const percent = progress ? Math.round((progress.index / progress.total) * 100) : 0;
  return (
    <div className="flex items-center gap-3" data-testid="queue-bar">
      <div className="min-w-0">
        {progress ? (
          <>
            <p
              aria-live="polite"
              className="text-xs font-medium whitespace-nowrap tabular-nums"
              data-testid="queue-position"
            >
              {t('review:queue.position', { index: progress.index, total: progress.total })}
            </p>
            <div
              aria-label={t('review:queue.progress')}
              aria-valuemax={progress.total}
              aria-valuemin={0}
              aria-valuenow={progress.index}
              className="mt-1 h-1 w-28 overflow-hidden rounded-sm bg-muted"
              role="progressbar"
            >
              <div className="h-full rounded-sm bg-primary" style={{ width: `${percent}%` }} />
            </div>
          </>
        ) : (
          <Button asChild className="-ml-2 h-8 px-2 text-xs" size="sm" variant="ghost">
            <Link to="/review">
              <ListChecks aria-hidden className="mr-1.5 h-3.5 w-3.5" />
              {t('review:queue.outside')}
            </Link>
          </Button>
        )}
      </div>
      <div className="flex items-center gap-1">
        <Button
          aria-keyshortcuts="["
          aria-label={t('review:queue.previous')}
          className="touch-min size-8"
          data-testid="queue-previous"
          disabled={!previous}
          size="icon"
          title={`${t('review:queue.previous')} [`}
          variant="outline"
          onClick={onPrevious}
        >
          <ChevronLeft aria-hidden className="h-4 w-4" />
        </Button>
        <Button
          aria-keyshortcuts="]"
          aria-label={t('review:queue.nextProduct')}
          className="touch-min size-8"
          data-testid="queue-next"
          disabled={!next}
          size="icon"
          title={`${t('review:queue.nextProduct')} ]`}
          variant="outline"
          onClick={onNext}
        >
          <ChevronRight aria-hidden className="h-4 w-4" />
        </Button>
        <Kbd className="ml-1 hidden xl:inline-flex">[ ]</Kbd>
      </div>
    </div>
  );
}
