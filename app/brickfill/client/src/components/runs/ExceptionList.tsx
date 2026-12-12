import { useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { ExceptionGroup } from '../../lib/runs';

/** What a person can do about a group: retry (through the dialog), attach evidence, ask an admin, or nothing. */
function Action({
  group,
  canRetry,
  onRetry,
}: {
  group: ExceptionGroup;
  canRetry: boolean;
  onRetry: (group: ExceptionGroup) => void;
}) {
  const { t } = useTranslation();
  if (group.retryable && group.action === 'RETRY') {
    if (!canRetry) return null;
    return (
      <Button
        className="touch-min"
        data-testid={`exception-retry-${group.code}`}
        size="sm"
        variant="outline"
        onClick={() => onRetry(group)}
      >
        {group.creditsTotal !== null
          ? t('runs:exceptions.retry', {
              count: group.count,
              credits: t('runs:credits', { count: group.creditsTotal }),
            })
          : t('runs:exceptions.retryNoCost', { count: group.count })}
      </Button>
    );
  }
  if (group.action === 'ATTACH_EVIDENCE') {
    const first = group.eans[0];
    return first ? (
      <Button asChild className="touch-min" size="sm" variant="outline">
        <Link data-testid={`exception-attach-${group.code}`} to={`/review/${encodeURIComponent(first)}`}>
          {t('runs:exceptions.attach')}
        </Link>
      </Button>
    ) : null;
  }
  if (group.action === 'NOTIFY_ADMIN') {
    return (
      <span className="text-sm font-medium text-muted-foreground" data-testid={`exception-admin-${group.code}`}>
        {t('runs:exceptions.admin')}
      </span>
    );
  }
  return <span className="text-sm text-muted-foreground">{t('runs:exceptions.noAction')}</span>;
}

/** Exceptions grouped by failure code, each with the plain sentence and the action that fits it. */
export function ExceptionList({
  groups,
  canRetry,
  onRetry,
  onRetryAll,
}: {
  groups: ExceptionGroup[];
  /** Without enrich.request the retry actions are not shown at all. */
  canRetry: boolean;
  onRetry: (group: ExceptionGroup) => void;
  /** Offered when more than one group can be retried: the run's own retry plan. */
  onRetryAll?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  if (groups.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="runs-exceptions-none">
        {t('runs:exceptions.none')}
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <ul className="divide-y rounded-lg border bg-card" data-testid="runs-exceptions-list">
        {groups.map((group) => (
          <li className="space-y-2 p-4" data-code={group.code} data-testid={`exception-${group.code}`} key={group.code}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">
                  <span className="tabular-nums">{group.count} ×</span>{' '}
                  {t(`runs:code.${group.known ? group.code : 'UNKNOWN'}`)}
                </p>
                <p className="text-xs text-muted-foreground">
                  <code>{group.code}</code>
                </p>
              </div>
              <Action canRetry={canRetry} group={group} onRetry={onRetry} />
            </div>
            <button
              aria-expanded={open === group.code}
              className="touch-min inline-flex min-h-8 items-center gap-1 rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              type="button"
              onClick={() => setOpen(open === group.code ? null : group.code)}
            >
              <ChevronDown aria-hidden className={`h-4 w-4 ${open === group.code ? 'rotate-180' : ''}`} />
              {open === group.code ? t('runs:exceptions.hide') : t('runs:exceptions.show')}
            </button>
            {open === group.code ? (
              <ul
                className="space-y-1 rounded-md border bg-background p-2 text-sm"
                data-testid={`exception-products-${group.code}`}
              >
                {group.items.map((item) => (
                  <li className="flex items-baseline justify-between gap-3" key={item.ean}>
                    <Link
                      className="touch-min inline-flex min-w-0 items-center truncate underline-offset-4 hover:underline"
                      to={`/review/${encodeURIComponent(item.ean)}`}
                    >
                      {item.title?.trim() || item.ean}
                    </Link>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.ean}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
      {canRetry ? <p className="text-xs text-muted-foreground">{t('runs:exceptions.retryHint')}</p> : null}
      {canRetry && onRetryAll && groups.filter((group) => group.retryable).length > 1 ? (
        <Button data-testid="exception-retry-all" size="sm" variant="outline" onClick={onRetryAll}>
          {t('runs:exceptions.retryNoCost', {
            count: groups.filter((g) => g.retryable).reduce((n, g) => n + g.count, 0),
          })}
        </Button>
      ) : null}
    </div>
  );
}
