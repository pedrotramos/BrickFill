import { Link } from 'react-router';
import { ArrowLeft, ListChecks } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { batchLink } from '../../lib/batch';
import { SampleBar } from './SampleCard';
import type { SampleMode } from './use-sample-mode';

/**
 * The banner of sample mode, above the product: it says this is a batch's sample, where in it (7 of 14), how many
 * defects the limit allows, and how to leave. It is the one visual difference between judging a sample product and
 * reviewing a product, so nobody mistakes one for the other.
 */
export function SampleBanner({ sample }: { sample: SampleMode }) {
  const { t } = useTranslation();
  const progress = sample.progress;
  return (
    <div
      className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-info/30 bg-info-soft px-4 py-2.5"
      data-testid="sample-banner"
      role="region"
      aria-label={t('batch:mode.title')}
    >
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <p className="flex items-center gap-2 text-sm font-semibold text-info">
          <ListChecks aria-hidden className="h-4 w-4 shrink-0" />
          {t('batch:mode.title')}
          {sample.position && progress ? (
            <span className="font-normal tabular-nums" data-testid="sample-position">
              · {t('batch:mode.position', { index: sample.position, total: progress.total })}
            </span>
          ) : null}
        </p>
        <p className="text-xs text-muted-foreground">{t('batch:mode.description')}</p>
      </div>
      {progress ? (
        <div className="flex w-full max-w-xs flex-col gap-1 sm:w-56">
          <SampleBar label={t('batch:mode.progress')} reviewed={progress.reviewed} total={progress.total} />
          <p className="text-xs tabular-nums text-muted-foreground" data-testid="sample-banner-progress">
            {t('batch:sample.progress', { reviewed: progress.reviewed, total: progress.total })} ·{' '}
            {t('batch:sample.defects', { defects: progress.defects, max: progress.maxDefects })}
          </p>
        </div>
      ) : null}
      <Button asChild className="touch-min" size="sm" variant="outline">
        <Link data-testid="sample-back" to={batchLink(sample.batchId)}>
          <ArrowLeft aria-hidden className="mr-1.5 h-4 w-4" />
          {t('batch:mode.back')}
        </Link>
      </Button>
    </div>
  );
}
