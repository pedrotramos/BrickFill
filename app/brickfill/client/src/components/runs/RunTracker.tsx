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
  Spinner,
} from '@databricks/appkit-ui/react';
import { Check, Circle } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { errorText } from '../../lib/api-errors';
import { formatDate, formatNumber } from '../../lib/formatters';
import { STAGE_KEYS, trackerOf, type Run, type RunItem } from '../../lib/runs';
import { RunProductsPreview } from './RunProductsPreview';
import { cancelRun } from './useRuns';

const RunTitle = ({ run }: { run: Run }) => {
  const { t } = useTranslation();
  return (
    <div className="min-w-0">
      <h3 className="flex flex-wrap items-baseline gap-x-2 text-base font-semibold">
        <Link
          className="touch-min inline-flex items-center rounded-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to={`/runs/${encodeURIComponent(run.id)}`}
        >
          {t('runs:run', { id: run.id })}
        </Link>
        <span className="text-sm font-normal text-muted-foreground">
          {t('runs:products', { count: run.counts.total })}
        </span>
      </h3>
      <p className="text-sm text-muted-foreground">
        {t('runs:requestedBy', { who: run.requestedBy || '—' })}
        {run.requestedAt ? ` · ${formatDate(run.requestedAt)}` : ''}
      </p>
    </div>
  );
};

/** The four stages as steps: icon, number and words, so the current one is never only a color. */
export function StageSteps({
  stages,
  current,
}: {
  stages: ReturnType<typeof trackerOf>['stages'];
  current: number | null;
}) {
  const { t } = useTranslation();
  return (
    <ol
      aria-label={t('runs:tracker.label')}
      className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4"
      data-testid="run-stages"
    >
      {STAGE_KEYS.map((key, index) => {
        const status = stages[index] ?? 'upcoming';
        const tone =
          status === 'done'
            ? 'border-success bg-success text-success-foreground'
            : status === 'current'
              ? 'border-primary bg-primary/10 text-primary'
              : 'border-border text-muted-foreground';
        return (
          <li
            aria-current={status === 'current' ? 'step' : undefined}
            className="relative flex items-center gap-2"
            data-status={status}
            data-testid={`run-stage-${key}`}
            key={key}
          >
            <span
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2 text-xs font-semibold ${tone}`}
            >
              {status === 'done' ? (
                <Check aria-hidden className="h-4 w-4" />
              ) : status === 'current' && current !== null ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <Circle aria-hidden className="h-2.5 w-2.5" />
              )}
            </span>
            <span className="min-w-0 text-sm">
              <span className={status === 'current' ? 'font-semibold' : 'font-medium'}>{t(`runs:stage.${key}`)}</span>
              <span className="block text-xs text-muted-foreground">
                {t(
                  status === 'done'
                    ? 'runs:tracker.stageDone'
                    : status === 'current'
                      ? 'runs:tracker.stageCurrent'
                      : 'runs:tracker.stageUpcoming'
                )}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Cancel is an outline button behind a confirmation that says plainly that spent credits are not refunded. */
export function CancelRun({ run, onDone }: { run: Run; onDone: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Button
        className="touch-min"
        data-testid={`run-cancel-${run.id}`}
        size="sm"
        variant="outline"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        {t('runs:cancel.button')}
      </Button>
      <AlertDialog open={open} onOpenChange={(next) => (busy ? undefined : setOpen(next))}>
        <AlertDialogContent data-testid="run-cancel-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('runs:cancel.title')}</AlertDialogTitle>
            <AlertDialogDescription>{t('runs:cancel.body')}</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p className="text-sm text-destructive" data-testid="run-cancel-error" role="alert">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('runs:cancel.keep')}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="run-cancel-confirm"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                setBusy(true);
                setError(null);
                cancelRun(run.id)
                  .then(() => {
                    setOpen(false);
                    onDone();
                  })
                  .catch((caught: unknown) => setError(errorText(caught, 'errors:RUN_CANCEL_FAILED')))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? t('runs:cancel.working') : t('runs:cancel.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** A run in progress (Uber's tracker): four stages in words, where it is, the credits so far, and Cancel. */
export function RunTracker({
  run,
  items,
  canCancel,
  onChanged,
  previewProducts = false,
}: {
  run: Run;
  items: RunItem[] | null;
  canCancel: boolean;
  /** Overview cards peek at the run's products; the run page lists them in full below, so it leaves this off. */
  previewProducts?: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const tracker = items ? trackerOf(items) : null;
  const finishedCount = run.counts.succeeded + run.counts.failed + run.counts.cancelled;
  const step =
    tracker?.current != null
      ? t('runs:tracker.step', {
          current: tracker.current + 1,
          total: STAGE_KEYS.length,
          name: t(`runs:stage.${STAGE_KEYS[tracker.current]!}`),
        })
      : t('runs:tracker.waiting');
  return (
    <section
      aria-label={t('runs:run', { id: run.id })}
      className="space-y-4 rounded-lg border bg-card p-4 sm:p-5"
      data-testid={`run-tracker-${run.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <RunTitle run={run} />
        {canCancel ? <CancelRun run={run} onDone={onChanged} /> : null}
      </div>
      {previewProducts ? <RunProductsPreview items={items} runId={run.id} /> : null}
      <StageSteps
        current={tracker?.current ?? null}
        stages={tracker?.stages ?? STAGE_KEYS.map(() => 'upcoming' as const)}
      />
      <div className="space-y-1 text-sm" role="status">
        <p className="font-medium" data-testid={`run-step-${run.id}`}>
          {step}
        </p>
        {tracker && tracker.imagesActive > 0 ? (
          <p className="text-muted-foreground" data-testid={`run-images-${run.id}`}>
            {t('runs:tracker.images', { count: tracker.imagesActive })}
          </p>
        ) : null}
        <p className="text-muted-foreground tabular-nums">
          {t('runs:tracker.counts', { done: finishedCount, total: run.counts.total })}
          {' · '}
          {run.creditsActual !== null
            ? t('runs:tracker.credits', {
                actual: formatNumber(run.creditsActual),
                estimated: formatNumber(run.creditsEstimated),
              })
            : t('runs:tracker.creditsUnknown', { estimated: formatNumber(run.creditsEstimated) })}
        </p>
        {run.startedAt ? (
          <p className="text-muted-foreground">{t('runs:tracker.since', { time: formatDate(run.startedAt) })}</p>
        ) : null}
      </div>
    </section>
  );
}
