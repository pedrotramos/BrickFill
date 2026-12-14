import { Link } from 'react-router';
import { Button, Card, CardContent } from '@databricks/appkit-ui/react';
import { Play } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { catalogHref } from '../../lib/catalog-url';
import { formatNumber } from '../../lib/formatters';

export interface ResumeTarget {
  ean: string;
  title: string | null;
  position: number;
  total: number;
}

/**
 * "Continue where you left off" (Spotify, Zeigarnik): the product in progress and where it sits in the reviewer's
 * queue, with the one filled button of the area. With nothing in progress it offers the next product of the queue;
 * with an empty queue it says why and where to go.
 */
export function ResumeCard({
  resume,
  nextEan,
  queueTotal,
}: {
  resume: ResumeTarget | null;
  nextEan: string | null;
  queueTotal: number;
}) {
  const { t } = useTranslation();
  const target = resume?.ean ?? (queueTotal > 0 ? nextEan : null);

  if (!target) {
    return (
      <Card className="py-5" data-testid="overview-resume">
        <CardContent className="space-y-1 px-5">
          <h2 className="text-sm font-semibold">{t('overview:queue.emptyTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('overview:queue.emptyDescription')}</p>
          <Button asChild className="mt-3" variant="outline">
            <Link to={catalogHref({ tab: 'not_enriched' })}>{t('overview:queue.emptyAction')}</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const resuming = Boolean(resume);
  const progress = resume && resume.total > 0 ? Math.min(100, (resume.position / resume.total) * 100) : 0;
  return (
    <Card className="py-5" data-testid="overview-resume">
      <CardContent className="flex flex-col gap-4 px-5 sm:flex-row sm:items-center">
        <span
          aria-hidden="true"
          className="grid size-12 shrink-0 place-items-center rounded-lg border bg-muted text-muted-foreground"
        >
          <Play className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {resuming ? t('overview:resume.heading') : t('overview:resume.startHeading')}
          </h2>
          {resume ? (
            <>
              <p className="line-clamp-2 text-lg leading-6 font-semibold" title={resume.title ?? resume.ean}>
                {resume.title?.trim() || resume.ean}
              </p>
              <div className="flex items-center gap-3">
                <div aria-hidden="true" className="h-1.5 w-40 max-w-full overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${progress}%` }} />
                </div>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('overview:resume.position', {
                    position: formatNumber(resume.position),
                    total: formatNumber(resume.total),
                  })}
                </p>
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('overview:resume.startDescription')}</p>
          )}
        </div>
        <Button asChild className="shrink-0 sm:self-center">
          <Link data-testid="overview-resume-cta" to={`/review/${encodeURIComponent(target)}`}>
            <Play aria-hidden className="h-4 w-4" />
            {resuming ? t('overview:resume.cta') : t('overview:resume.startCta')}
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
