import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { ListX } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { batchLink, nextToJudge, sampleLink, type SampleModeState } from '../../lib/batch';
import type { SampleMode } from './use-sample-mode';

const KEY: Record<Exclude<SampleModeState, 'loading' | 'active'>, string> = {
  'not-found': 'notFound',
  unavailable: 'unavailable',
  error: 'error',
  closed: 'closed',
  'not-in-sample': 'notInSample',
};

/**
 * What a `?batch=` address is when it is not sample mode: an old, foreign or made-up batch, one the person may not
 * use, a failed read, a closed batch, or a product that is not in the sample. It says so plainly and offers the way
 * out; it never shows the "Sample mode" banner or a verdict control, because nothing here can be judged.
 */
export function SampleProblem({
  state,
  sample,
  ean,
}: {
  state: Exclude<SampleModeState, 'loading' | 'active'>;
  sample: SampleMode;
  ean: string;
}) {
  const { t } = useTranslation();
  const key = KEY[state];
  const next = sample.batch ? nextToJudge(sample.batch.sample, ean) : null;
  const first = sample.batch?.sample[0]?.ean ?? null;
  const target = next ?? first;
  // the address names a batch that may not exist: the batch screen then starts clean, with no id
  const toBatch = state === 'not-found' || state === 'unavailable' ? batchLink(null) : batchLink(sample.batchId);
  return (
    <div
      className="mx-auto mt-6 w-full max-w-xl space-y-4 rounded-xl border bg-card px-6 py-6"
      data-state={state}
      data-testid="sample-problem"
      role={state === 'error' ? 'alert' : 'status'}
    >
      <div className="flex items-start gap-3">
        <ListX aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t(`batch:mode.problem.${key}.title`)}</h1>
          <p className="text-sm text-muted-foreground">{t(`batch:mode.problem.${key}.description`)}</p>
          {state === 'error' && sample.loadError ? (
            <p className="text-sm text-muted-foreground">{sample.loadError}</p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 pl-8">
        {state === 'error' ? (
          <Button className="touch-min" data-testid="sample-problem-retry" onClick={sample.retry}>
            {t('common:actions.retry')}
          </Button>
        ) : null}
        {state === 'not-in-sample' && target && sample.batchId ? (
          <Button asChild className="touch-min">
            <Link data-testid="sample-problem-next" to={sampleLink(target, sample.batchId)}>
              {t('batch:mode.problem.nextSample')}
            </Link>
          </Button>
        ) : null}
        {state === 'not-in-sample' || state === 'closed' ? (
          <Button asChild className="touch-min" variant="outline">
            <Link data-testid="sample-problem-normal" to={`/review/${encodeURIComponent(ean)}`}>
              {t('batch:mode.problem.normal')}
            </Link>
          </Button>
        ) : null}
        <Button asChild className="touch-min" variant="outline">
          <Link data-testid="sample-problem-batch" to={state === 'unavailable' ? '/review' : toBatch}>
            {state === 'unavailable' ? t('batch:mode.problem.toQueue') : t('batch:mode.problem.toBatch')}
          </Link>
        </Button>
      </div>
    </div>
  );
}
