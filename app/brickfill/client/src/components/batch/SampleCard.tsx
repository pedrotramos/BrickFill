import { useState } from 'react';
import { Link } from 'react-router';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Kbd,
} from '@databricks/appkit-ui/react';
import { ArrowRight, CircleCheck, CircleDashed, CircleX, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';
import { nextToJudge, progressOf, sampleLink, samplePhase, type Batch, type SampleItem } from '../../lib/batch';
import { StepFrame, type StepState } from './StepFrame';
import type { Busy } from './use-batch-flow';

function Verdict({ item }: { item: SampleItem }) {
  const { t } = useTranslation();
  if (item.verdict === 'PASS') {
    return (
      <span className="flex items-center gap-1.5 text-sm text-success">
        <CircleCheck aria-hidden className="h-4 w-4" />
        {t('batch:sample.pass')}
      </span>
    );
  }
  if (item.verdict === 'DEFECT') {
    return (
      <span className="flex items-center gap-1.5 text-sm font-medium text-destructive">
        <CircleX aria-hidden className="h-4 w-4" />
        {t('batch:sample.defect')}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
      <CircleDashed aria-hidden className="h-4 w-4" />
      {t('batch:sample.to')}
    </span>
  );
}

/** The thin bar of "7 of 14 judged" (Goal-Gradient). The width is the only thing that changes; it never animates opacity. */
export function SampleBar({ reviewed, total, label }: { reviewed: number; total: number; label: string }) {
  return (
    <div
      aria-label={label}
      aria-valuemax={total}
      aria-valuemin={0}
      aria-valuenow={reviewed}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      role="progressbar"
    >
      <div
        className="h-full rounded-full bg-primary"
        style={{ width: `${total === 0 ? 0 : Math.round((reviewed / total) * 100)}%` }}
      />
    </div>
  );
}

export function SampleCard({
  state,
  batch,
  plannedSize,
  busy,
  onCancel,
}: {
  state: StepState;
  batch: Batch | null;
  /** How many products the sample will have, from the eligibility, before it is drawn. */
  plannedSize: number | null;
  busy: Busy;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  const [asking, setAsking] = useState(false);

  if (!batch) {
    return (
      <StepFrame
        id="batch-step-sample"
        number={2}
        state={state}
        testId="batch-sample"
        title={t('batch:sample.heading')}
      >
        <div className="space-y-1 text-sm text-muted-foreground">
          <p>{t('batch:sample.description')}</p>
          <p data-testid="batch-sample-waiting">
            {plannedSize ? t('batch:sample.planned', { count: plannedSize }) : t('batch:sample.waiting')}
          </p>
        </div>
      </StepFrame>
    );
  }

  const progress = progressOf(batch);
  const phase = samplePhase(progress);
  const next = nextToJudge(batch.sample);
  const first = batch.sample[0]?.ean ?? null;
  const target = next ?? first;
  const defect = batch.sample.find((item) => item.verdict === 'DEFECT');
  const label =
    progress.reviewed === 0
      ? t('batch:sample.start')
      : phase === 'JUDGING'
        ? t('batch:sample.next')
        : t('batch:sample.again');
  const closed = batch.state !== 'SAMPLING' && batch.state !== 'BLOCKED';

  return (
    <StepFrame
      aside={
        <span data-testid="batch-sample-progress">
          {t('batch:sample.progress', { reviewed: progress.reviewed, total: progress.total })}
        </span>
      }
      id="batch-step-sample"
      number={2}
      state={state}
      testId="batch-sample"
      title={t('batch:sample.heading')}
    >
      <div className="space-y-5">
        <p className="text-sm text-muted-foreground">{t('batch:sample.description')}</p>

        <div className="space-y-2">
          <SampleBar label={t('batch:sample.progressLabel')} reviewed={progress.reviewed} total={progress.total} />
          <p
            className={`text-sm tabular-nums ${progress.defects > progress.maxDefects ? 'font-medium text-destructive' : 'text-muted-foreground'}`}
            data-testid="batch-defects"
          >
            {t('batch:sample.defects', { defects: progress.defects, max: progress.maxDefects })}
          </p>
        </div>

        {phase === 'OVER_LIMIT' ? (
          <div
            className="space-y-3 rounded-lg border border-destructive/30 bg-danger-soft px-4 py-3"
            data-testid="batch-over-limit"
            role="alert"
          >
            <div className="flex items-start gap-2.5">
              <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <div className="space-y-0.5">
                <p className="text-sm font-semibold">{t('batch:sample.over.title')}</p>
                <p className="text-sm">{t('batch:sample.over.description', { max: progress.maxDefects })}</p>
              </div>
            </div>
            {defect && !closed ? (
              <Button asChild size="sm" variant="outline">
                <Link data-testid="batch-open-defect" to={sampleLink(defect.ean, batch.id)}>
                  {t('batch:sample.over.open')}
                </Link>
              </Button>
            ) : null}
          </div>
        ) : null}

        {!closed && target ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button asChild className="touch-min" variant={phase === 'JUDGING' ? 'default' : 'outline'}>
              <Link data-testid="batch-open-next" to={sampleLink(target, batch.id)}>
                {label}
                <ArrowRight aria-hidden className="ml-2 h-4 w-4" />
              </Link>
            </Button>
            <p className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
              <Kbd>A</Kbd>
              <Kbd>R</Kbd>
              {t('batch:sample.keys')}
            </p>
          </div>
        ) : null}

        <ol
          aria-label={t('batch:sample.listLabel')}
          className="grid grid-cols-[minmax(0,1fr)] gap-2 lg:grid-cols-2"
          data-testid="batch-sample-list"
        >
          {batch.sample.map((item, index) => (
            <li className="min-w-0" key={item.ean}>
              <Link
                className={`touch-min flex items-center gap-3 rounded-lg border px-3 py-2 transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                  item.verdict === 'DEFECT' ? 'border-destructive/40 bg-danger-soft' : 'bg-background'
                }`}
                data-testid={`batch-sample-item-${item.ean}`}
                data-verdict={item.verdict ?? 'none'}
                to={sampleLink(item.ean, batch.id)}
              >
                <span className="w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                  {formatNumber(index + 1, language)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.title || item.ean}</span>
                  <span
                    className={`block text-xs tabular-nums ${item.verdict === 'DEFECT' ? 'text-foreground' : 'text-muted-foreground'}`}
                  >
                    {item.ean}
                  </span>
                </span>
                <Verdict item={item} />
              </Link>
            </li>
          ))}
        </ol>

        {!closed ? (
          <div className="flex justify-end border-t pt-4">
            <Button
              className="touch-min"
              data-testid="batch-cancel"
              disabled={busy === 'cancel'}
              variant="outline"
              onClick={() => setAsking(true)}
            >
              {busy === 'cancel' ? t('batch:sample.cancelling') : t('batch:sample.cancel')}
            </Button>
          </div>
        ) : null}
      </div>

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent data-testid="batch-cancel-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('batch:sample.cancelTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('batch:sample.cancelDescription')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="batch-cancel-keep">{t('batch:sample.cancelKeep')}</AlertDialogCancel>
            <AlertDialogAction data-testid="batch-cancel-confirm" onClick={onCancel}>
              {t('batch:sample.cancel')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </StepFrame>
  );
}
