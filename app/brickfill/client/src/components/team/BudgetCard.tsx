import { Alert, AlertDescription, Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { CircleAlert, Info } from 'lucide-react';
import i18n from '../../i18n';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';
import { Meter } from './Meter';
import { budgetStatus } from './team-model';

export interface BudgetSummary {
  used: number;
  monthly: number | null;
  alertPercent: number;
  /** Credits held by products still in the queue (administrators only). */
  reserved?: number;
  /** Median credits per product (administrators only). */
  medianCredits?: number;
  month?: string;
}

/**
 * The month's credits (ui-spec §4.10): "18,420 of 40,000 credits · 46%", a meter with the alert mark, and a note that
 * says what happens at the alert and at 100% (new requests stop, the scheduled batch continues).
 */
function monthName(month: string): string {
  const date = new Date(`${month}-01T12:00:00`);
  return Number.isNaN(date.getTime())
    ? month
    : new Intl.DateTimeFormat(i18n.resolvedLanguage ?? 'en', { month: 'long', year: 'numeric' }).format(date);
}

export function BudgetCard({ budget }: { budget: BudgetSummary }) {
  const { t } = useTranslation();
  const status = budgetStatus(budget);
  const note =
    status.state === 'ok'
      ? 'ok'
      : status.state === 'alert'
        ? 'alert'
        : status.state === 'exhausted'
          ? 'exhausted'
          : null;
  return (
    <Card className="gap-3 py-5" data-testid="team-budget">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('team:budget.heading')}</CardTitle>
        {budget.month ? (
          <p className="text-xs text-muted-foreground">{t('team:budget.month', { month: monthName(budget.month) })}</p>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3 px-5">
        {status.state === 'unset' ? (
          <div>
            <p className="text-sm font-medium">{t('team:budget.noBudget')}</p>
            <p className="mt-1 text-sm text-muted-foreground">{t('team:budget.noBudgetHint')}</p>
            <p className="mt-3 text-2xl leading-none font-semibold tabular-nums" data-testid="team-budget-used">
              {t('team:limits.credits', { count: Math.round(budget.used), formatted: formatNumber(budget.used) })}
            </p>
          </div>
        ) : (
          <>
            <p className="text-2xl leading-none font-semibold tabular-nums" data-testid="team-budget-summary">
              {t('team:budget.summary', {
                used: formatNumber(budget.used),
                total: formatNumber(budget.monthly),
                percent: status.percent,
              })}
            </p>
            <Meter
              label={t('team:budget.meter', { percent: status.percent })}
              mark={budget.alertPercent}
              testId="team-budget-meter"
              tone={status.state === 'alert' ? 'alert' : status.state === 'exhausted' ? 'exhausted' : 'ok'}
              value={status.barPercent}
            />
            <p className="text-xs text-muted-foreground">
              {t('team:budget.alertMark', { percent: budget.alertPercent })}
            </p>
          </>
        )}
        {note ? (
          <Alert
            className={
              status.state === 'ok'
                ? ''
                : status.state === 'alert'
                  ? 'border-warning/40 bg-warning-soft'
                  : 'border-destructive/40 bg-danger-soft'
            }
            data-testid={`team-budget-note-${note}`}
          >
            {status.state === 'ok' ? (
              <Info aria-hidden className="h-4 w-4" />
            ) : (
              <CircleAlert aria-hidden className="h-4 w-4" />
            )}
            <AlertDescription className="text-foreground">
              {t(`team:budget.${note}`, { percent: status.percent })}
            </AlertDescription>
          </Alert>
        ) : null}
        {budget.medianCredits !== undefined || budget.reserved ? (
          <div className="space-y-1 border-t pt-3">
            {budget.medianCredits !== undefined ? (
              <dl className="flex items-baseline justify-between gap-3 text-sm">
                <dt className="text-muted-foreground">{t('team:budget.median')}</dt>
                <dd className="font-medium tabular-nums" data-testid="team-budget-median">
                  {t('team:budget.medianValue', { count: budget.medianCredits })}
                </dd>
              </dl>
            ) : null}
            {budget.reserved ? (
              <p className="text-xs text-muted-foreground">{t('team:budget.reserved', { count: budget.reserved })}</p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
