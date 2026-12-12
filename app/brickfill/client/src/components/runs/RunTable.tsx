import { Link } from 'react-router';
import { AlertTriangle, CheckCircle2, CircleSlash, Clock, Loader, XCircle, type LucideIcon } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatDate, formatNumber } from '../../lib/formatters';
import { formatDuration, runDurationMs, runPhase, type Run, type RunPhase } from '../../lib/runs';

const PHASE_ICON: Record<RunPhase, LucideIcon> = {
  QUEUED: Clock,
  RUNNING: Loader,
  DONE: CheckCircle2,
  DONE_WITH_FAILURES: AlertTriangle,
  FAILED: XCircle,
  CANCELLED: CircleSlash,
};

const PHASE_TONE: Record<RunPhase, string> = {
  QUEUED: 'text-muted-foreground',
  RUNNING: 'text-info',
  DONE: 'text-success',
  DONE_WITH_FAILURES: 'text-warning',
  FAILED: 'text-destructive',
  CANCELLED: 'text-muted-foreground',
};

/** The state of a run: icon and words, never color alone. */
export function PhaseTag({ run }: { run: Run }) {
  const { t } = useTranslation();
  const phase = runPhase(run);
  const Icon = PHASE_ICON[phase];
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap text-sm font-medium ${PHASE_TONE[phase]}`}
      data-phase={phase}
    >
      <Icon aria-hidden className="h-4 w-4" />
      {t(`runs:phase.${phase}`, { count: run.counts.failed })}
    </span>
  );
}

const sourceLabel = (source: string, t: (key: string) => string) =>
  source === 'USER' || source === 'DAILY_BATCH' ? t(`runs:source.${source}`) : source;

function credits(run: Run): string {
  const estimated = formatNumber(run.creditsEstimated);
  return run.creditsActual === null ? estimated : `${estimated} / ${formatNumber(run.creditsActual)}`;
}

/**
 * The history (Uber's trip list): a table from 768px, a divided list below it. Every row opens the run's receipt.
 */
export function RunTable({ runs, now }: { runs: Run[]; now: Date }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  return (
    <div data-testid="runs-history-table">
      <table className="hidden w-full text-sm md:table">
        <caption className="sr-only">{t('runs:table.label')}</caption>
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {(['run', 'requestedBy', 'source', 'products', 'state', 'credits', 'duration', 'start'] as const).map(
              (key) => (
                <th className="px-3 py-2 font-medium" key={key} scope="col">
                  {t(`runs:table.${key}`)}
                </th>
              )
            )}
          </tr>
        </thead>
        <tbody className="divide-y">
          {runs.map((run) => (
            <tr className="hover:bg-muted/50" data-testid={`run-row-${run.id}`} key={run.id}>
              <td className="px-3 py-2.5">
                <Link
                  className="touch-min inline-flex items-center rounded-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  to={`/runs/${encodeURIComponent(run.id)}`}
                >
                  {t('runs:run', { id: run.id })}
                </Link>
              </td>
              <td className="max-w-48 truncate px-3 py-2.5">{run.requestedBy || '—'}</td>
              <td className="px-3 py-2.5">{sourceLabel(run.source, t)}</td>
              <td className="px-3 py-2.5 tabular-nums">{formatNumber(run.counts.total)}</td>
              <td className="px-3 py-2.5">
                <PhaseTag run={run} />
              </td>
              <td className="px-3 py-2.5 tabular-nums">{credits(run)}</td>
              <td className="px-3 py-2.5 tabular-nums">{formatDuration(runDurationMs(run, now), language) ?? '—'}</td>
              <td className="px-3 py-2.5 whitespace-nowrap">{run.requestedAt ? formatDate(run.requestedAt) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul aria-label={t('runs:table.label')} className="divide-y md:hidden">
        {runs.map((run) => (
          <li data-testid={`run-row-${run.id}`} key={run.id}>
            <Link
              className="touch-min flex flex-col gap-1 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              to={`/runs/${encodeURIComponent(run.id)}`}
            >
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{t('runs:run', { id: run.id })}</span>
                <PhaseTag run={run} />
              </span>
              <span className="text-sm text-muted-foreground">
                {t('runs:products', { count: run.counts.total })} · {sourceLabel(run.source, t)}
                {run.requestedAt ? ` · ${formatDate(run.requestedAt)}` : ''}
              </span>
              <span className="text-sm text-muted-foreground tabular-nums">
                {t('runs:table.credits')}: {credits(run)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
