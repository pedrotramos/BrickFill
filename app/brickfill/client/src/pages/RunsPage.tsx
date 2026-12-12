import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Alert, AlertDescription, Button, Skeleton } from '@databricks/appkit-ui/react';
import { AlertCircle, ArrowLeft, Bell, X } from 'lucide-react';
import { EnrichConfirmDialog } from '../components/EnrichConfirmDialog';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { ExceptionList } from '../components/runs/ExceptionList';
import { ReceiptItems, RunReceipt } from '../components/runs/RunReceipt';
import { PhaseTag, RunTable } from '../components/runs/RunTable';
import { RunTracker } from '../components/runs/RunTracker';
import { useRunDetail, useRuns } from '../components/runs/useRuns';
import { useTranslation } from '../i18n/react';
import { canCancelRun, canRetry as mayRetry, useMe } from '../lib/capabilities';
import type { PlanRequest } from '../lib/enrichment';
import { formatDate } from '../lib/formatters';
import {
  failuresAcrossRuns,
  groupExceptions,
  isRunOpen,
  runPhase,
  splitRuns,
  type ExceptionGroup,
  type Run,
} from '../lib/runs';

const PAGE = 25;

/** What to retry: the products of one group, or everything a run can retry; both go through the confirmation. */
type Retry = { eans: string[] } | { runId: string };

function useRetry(onStarted: () => void) {
  const { t } = useTranslation();
  const [retry, setRetry] = useState<Retry | null>(null);
  const request: PlanRequest | null = retry
    ? 'runId' in retry
      ? { kind: 'retry', runId: retry.runId }
      : { kind: 'eans', eans: retry.eans }
    : null;
  const dialog = (
    <EnrichConfirmDialog
      eans={[]}
      request={request}
      title={retry && 'eans' in retry ? t('enrichment:dialog.titleRetry', { count: retry.eans.length }) : undefined}
      onClose={() => setRetry(null)}
      onStarted={() => {
        setRetry(null);
        onStarted();
      }}
    />
  );
  return {
    dialog,
    retryGroup: (group: ExceptionGroup) => setRetry({ eans: group.eans }),
    retryRun: (runId: string) => setRetry({ runId }),
  };
}

function Notices({ runs, onDismiss }: { runs: Run[]; onDismiss: () => void }) {
  const { t } = useTranslation();
  if (runs.length === 0) return null;
  return (
    <div aria-live="polite" className="space-y-2" data-testid="runs-notices" role="status">
      {runs.map((run) => {
        const phase = runPhase(run);
        const text =
          phase === 'FAILED'
            ? t('runs:notice.failed', { id: run.id })
            : phase === 'CANCELLED'
              ? t('runs:notice.cancelled', { id: run.id })
              : phase === 'DONE_WITH_FAILURES'
                ? t('runs:notice.finishedFailures', { id: run.id, count: run.counts.failed })
                : t('runs:notice.finished', { id: run.id });
        return (
          <div
            className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm"
            data-testid={`runs-notice-${run.id}`}
            key={run.id}
          >
            <Bell aria-hidden className="h-4 w-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1">
              {text}{' '}
              <Link className="font-medium underline underline-offset-4" to={`/runs/${encodeURIComponent(run.id)}`}>
                {t('runs:run', { id: run.id })}
              </Link>
            </span>
            <PhaseTag run={run} />
          </div>
        );
      })}
      <Button
        aria-label={t('common:actions.clear')}
        className="touch-min"
        size="sm"
        variant="ghost"
        onClick={onDismiss}
      >
        <X aria-hidden className="h-4 w-4" />
        {t('common:actions.clear')}
      </Button>
    </div>
  );
}

function Heading({ id, children }: { id: string; children: string }) {
  return (
    <h2 className="text-base font-semibold" id={id}>
      {children}
    </h2>
  );
}

/** `/runs`: what is running, what went wrong, and the last 24 hours (ui-spec 4.8). */
function RunsOverview() {
  const { t } = useTranslation();
  const data = useRuns();
  const me = useMe();
  const { dialog, retryGroup, retryRun } = useRetry(data.refresh);
  const [older, setOlder] = useState(PAGE);
  const [showOlder, setShowOlder] = useState(false);
  const now = new Date();
  const split = splitRuns(data.runs, now);
  const exceptions = useMemo(() => {
    const details = [...data.details.values()].filter((detail) => !isRunOpen(detail));
    return groupExceptions(failuresAcrossRuns(details));
  }, [data.details]);
  const firstRetryable = useMemo(
    () => [...data.details.values()].find((detail) => !isRunOpen(detail) && detail.counts.failed > 0)?.id,
    [data.details]
  );

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6" data-testid="page-runs">
      <PageHeader
        actions={<RefreshButton busy={data.loading} label={t('runs:refresh')} onClick={data.refresh} />}
        description={t('runs:subtitle')}
        title={t('runs:title')}
      />
      <Notices runs={data.finished} onDismiss={data.dismissFinished} />

      {data.error && data.runs.length === 0 ? (
        <Alert data-testid="runs-error" role="alert" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            {data.error}
            <Button size="sm" variant="outline" onClick={data.refresh}>
              {t('runs:retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {data.loading && data.runs.length === 0 && !data.error ? (
        <div className="space-y-3" data-testid="runs-loading" role="status">
          <span className="sr-only">{t('runs:loading')}</span>
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}

      {!data.loading && !data.error && data.runs.length === 0 ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed p-8" data-testid="runs-empty">
          <p className="font-semibold">{t('runs:empty.title')}</p>
          <p className="max-w-md text-sm text-muted-foreground">{t('runs:empty.description')}</p>
          <Button asChild variant="outline">
            <Link to="/catalog">{t('runs:empty.action')}</Link>
          </Button>
        </div>
      ) : null}

      {split.open.length > 0 ? (
        <section aria-labelledby="runs-in-progress" className="space-y-3" data-testid="runs-in-progress">
          <Heading id="runs-in-progress">{t('runs:inProgress')}</Heading>
          {split.open.map((run) => (
            <RunTracker
              canCancel={canCancelRun(me, run.requestedBy)}
              items={data.details.get(run.id)?.items ?? null}
              key={run.id}
              run={run}
              onChanged={data.refresh}
            />
          ))}
        </section>
      ) : null}

      {exceptions.length > 0 ? (
        <section aria-labelledby="runs-exceptions" className="space-y-3" data-testid="runs-exceptions">
          <Heading id="runs-exceptions">{t('runs:exceptions.title')}</Heading>
          <ExceptionList
            canRetry={mayRetry(me)}
            groups={exceptions}
            onRetry={retryGroup}
            onRetryAll={firstRetryable ? () => retryRun(firstRetryable) : undefined}
          />
        </section>
      ) : null}

      {split.recent.length > 0 || split.older.length > 0 ? (
        <section aria-labelledby="runs-history" className="space-y-3" data-testid="runs-history">
          <Heading id="runs-history">{t('runs:history')}</Heading>
          {split.recent.length > 0 ? (
            <RunTable now={now} runs={split.recent} />
          ) : (
            <p className="text-sm text-muted-foreground">{t('runs:none')}</p>
          )}
          {split.older.length > 0 ? (
            <div className="space-y-2" data-testid="runs-older">
              {showOlder ? (
                <>
                  <h3 className="text-sm font-semibold text-muted-foreground">{t('runs:olderTitle')}</h3>
                  <RunTable now={now} runs={split.older.slice(0, older)} />
                </>
              ) : null}
              {!showOlder || split.older.length > older ? (
                <Button
                  data-testid="runs-load-older"
                  size="sm"
                  variant="outline"
                  onClick={() => (showOlder ? setOlder((n) => n + PAGE) : setShowOlder(true))}
                >
                  {t('runs:loadOlder')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {dialog}
    </div>
  );
}

/** `/runs/:requestId`: one run, its receipt or tracker, what failed in it, and its products. */
function RunDetailView({ id }: { id: string }) {
  const { t } = useTranslation();
  const { detail, loading, failure, refresh } = useRunDetail(id);
  const me = useMe();
  const { dialog, retryGroup, retryRun } = useRetry(refresh);
  const groups = useMemo(() => (detail ? groupExceptions(detail.items) : []), [detail]);
  const back = (
    <Link
      className="touch-min inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
      to="/runs"
    >
      <ArrowLeft aria-hidden className="h-4 w-4" />
      {t('runs:detail.back')}
    </Link>
  );
  if (loading && !detail) {
    return (
      <div className="mx-auto w-full max-w-5xl space-y-3" data-testid="page-runs" role="status">
        <span className="sr-only">{t('runs:loading')}</span>
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="mx-auto w-full max-w-5xl space-y-4" data-testid="page-runs">
        {back}
        <Alert
          data-testid={failure?.status === 404 ? 'runs-not-found' : 'runs-error'}
          role="alert"
          variant="destructive"
        >
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            {failure?.status === 404 ? t('runs:detail.notFound') : (failure?.message ?? t('runs:loadFailed'))}
          </AlertDescription>
        </Alert>
      </div>
    );
  }
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6" data-testid="page-runs">
      {back}
      <PageHeader
        actions={<RefreshButton label={t('runs:refresh')} onClick={refresh} />}
        description={`${t('runs:requestedBy', { who: detail.requestedBy || '—' })}${detail.requestedAt ? ` · ${formatDate(detail.requestedAt)}` : ''}`}
        title={t('runs:run', { id: detail.id })}
      />
      <div data-testid="run-detail-phase">
        <PhaseTag run={detail} />
      </div>
      {isRunOpen(detail) ? (
        <RunTracker
          canCancel={canCancelRun(me, detail.requestedBy)}
          items={detail.items}
          run={detail}
          onChanged={refresh}
        />
      ) : (
        <RunReceipt items={detail.items} run={detail} />
      )}
      <section aria-labelledby="run-exceptions" className="space-y-3">
        <Heading id="run-exceptions">{t('runs:exceptions.title')}</Heading>
        <ExceptionList
          canRetry={mayRetry(me)}
          groups={groups}
          onRetry={retryGroup}
          onRetryAll={() => retryRun(detail.id)}
        />
      </section>
      {isRunOpen(detail) ? (
        <section aria-labelledby="run-products" className="space-y-3">
          <Heading id="run-products">{t('runs:detail.products')}</Heading>
          <ReceiptItems items={detail.items} language="en" />
        </section>
      ) : null}
      {dialog}
    </div>
  );
}

export function RunsPage() {
  const { requestId } = useParams();
  return requestId ? <RunDetailView id={requestId} key={requestId} /> : <RunsOverview />;
}
