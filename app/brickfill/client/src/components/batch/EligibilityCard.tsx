import { Link } from 'react-router';
import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { Check, CircleCheck, Dices, ListChecks, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { CategoryCombobox } from '../CategoryCombobox';
import type { CategoryOption } from '../../lib/category-tree';
import { formatDate, formatNumber } from '../../lib/formatters';
import { eligibilityRows, type Batch, type Eligibility } from '../../lib/batch';
import type { Busy } from './use-batch-flow';
import { StepFrame, type StepState } from './StepFrame';

const RULE_KEYS = ['awaiting', 'clean', 'evidence', 'critical', 'images'] as const;

/** The rule that decides who qualifies, in the words of the people who read it: always on screen (trust). */
function Rule() {
  const { t } = useTranslation();
  return (
    <div className="space-y-2" data-testid="batch-rule">
      <h3 className="text-sm font-semibold">{t('batch:eligible.ruleTitle')}</h3>
      <ul className="space-y-1.5 text-sm text-muted-foreground">
        {RULE_KEYS.map((key) => (
          <li className="flex items-start gap-2" key={key}>
            <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            {t(`batch:eligible.rule.${key}`)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Why the other products stay out: largest first, each with how many (Working Memory: the reasons next to the number). */
export function ReasonList({ rows }: { rows: ReturnType<typeof eligibilityRows> }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  return (
    <ul className="divide-y rounded-lg border" data-testid="batch-reasons">
      {rows.map((row) => (
        <li className="flex items-baseline gap-3 px-3 py-2 text-sm" data-reason={row.reason} key={row.reason}>
          <span className="w-10 shrink-0 text-right font-semibold tabular-nums">
            {formatNumber(row.count, language)}
          </span>
          <span className="min-w-0 text-muted-foreground">
            {row.known ? t(`batch:eligible.reason.${row.reason}`) : t('batch:eligible.reason.unknown')}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function EligibilityCard({
  state,
  category,
  categories,
  categoriesFailed,
  eligibility,
  openBatch,
  busy,
  error,
  resumed,
  onCategory,
  onDraw,
  onRetry,
}: {
  state: StepState;
  category: string | null;
  categories: readonly CategoryOption[];
  categoriesFailed: boolean;
  eligibility:
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; data: Eligibility }
    | { status: 'error'; message: string };
  openBatch: Batch | null;
  busy: Busy;
  error: string | null;
  resumed: boolean;
  onCategory: (id: string | null) => void;
  onDraw: () => void;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? 'en';
  const name = categories.find((option) => option.id === (openBatch?.categoryId ?? category))?.name ?? category;

  // a batch is open: this step is done, and says what the batch holds
  if (openBatch) {
    return (
      <StepFrame
        aside={name}
        id="batch-step-eligible"
        number={1}
        state="done"
        testId="batch-eligible"
        title={t('batch:eligible.heading')}
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <p className="text-2xl font-semibold tabular-nums" data-testid="batch-size">
            {formatNumber(openBatch.size, language)}
          </p>
          <p className="text-sm text-muted-foreground">
            {t('batch:eligible.inBatch', { count: openBatch.size })}
            {openBatch.createdAt ? ` · ${formatDate(openBatch.createdAt, language)}` : ''}
          </p>
        </div>
        {resumed ? (
          <p className="mt-3 flex items-start gap-2 text-sm text-muted-foreground" role="status">
            <ListChecks aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            {t('batch:sample.resumed', {
              reviewed: openBatch.sample.filter((item) => item.verdict).length,
              total: openBatch.sample.length,
            })}
          </p>
        ) : null}
      </StepFrame>
    );
  }

  const data = eligibility.status === 'ready' ? eligibility.data : null;
  const rows = data ? eligibilityRows(data.notEligible) : [];
  const needPerson = rows.reduce((sum, row) => sum + row.count, 0);
  const drawing = busy === 'draw';

  return (
    <StepFrame
      aside={
        data && data.eligible > 0 ? t('batch:eligible.of', { total: formatNumber(data.scanned, language) }) : undefined
      }
      id="batch-step-eligible"
      number={1}
      state={state}
      testId="batch-eligible"
      title={t('batch:eligible.heading')}
    >
      <div className="space-y-5">
        <div className="flex flex-col gap-2 sm:max-w-sm">
          <label className="text-sm font-medium" htmlFor="batch-category">
            {t('batch:category.label')}
          </label>
          <CategoryCombobox
            id="batch-category"
            options={categories}
            placeholder={t('batch:category.placeholder')}
            value={category}
            onChange={(value) => onCategory(value)}
          />
          {categoriesFailed ? (
            <p className="text-sm text-destructive" role="alert">
              {t('batch:category.loadFailed')}
            </p>
          ) : null}
        </div>

        {!category ? (
          <div className="grid gap-6 lg:grid-cols-2">
            <p className="text-sm text-muted-foreground" data-testid="batch-choose">
              {t('batch:eligible.choose')}
            </p>
            <Rule />
          </div>
        ) : eligibility.status === 'loading' || eligibility.status === 'idle' ? (
          <div className="space-y-3" role="status">
            <span className="sr-only">{t('batch:eligible.checking')}</span>
            <Skeleton className="h-10 w-48" />
            <Skeleton className="h-24" />
          </div>
        ) : eligibility.status === 'error' ? (
          <div
            className="space-y-3 rounded-lg border bg-danger-soft px-4 py-3"
            data-testid="batch-eligibility-error"
            role="alert"
          >
            <p className="text-sm font-semibold text-destructive">{t('batch:eligible.loadFailed')}</p>
            <p className="text-sm text-muted-foreground">{eligibility.message}</p>
            <Button size="sm" variant="outline" onClick={onRetry}>
              {t('common:actions.retry')}
            </Button>
          </div>
        ) : data && data.eligible === 0 ? (
          <div className="space-y-4" data-testid="batch-none-eligible">
            <div className="space-y-1">
              <p className="text-base font-semibold">{t('batch:eligible.emptyTitle')}</p>
              <p className="text-sm text-muted-foreground">
                {needPerson > 0 ? t('batch:eligible.empty', { count: needPerson }) : t('batch:eligible.emptyNothing')}
              </p>
            </div>
            {rows.length > 0 ? <ReasonList rows={rows} /> : null}
            <Button asChild variant="outline">
              <Link to="/review">{t('batch:eligible.openQueue')}</Link>
            </Button>
          </div>
        ) : data ? (
          <div className="space-y-5">
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-4">
                <div className="flex items-baseline gap-3">
                  <p className="text-4xl font-semibold tabular-nums" data-testid="batch-eligible-count">
                    {formatNumber(data.eligible, language)}
                  </p>
                  <p className="text-sm text-muted-foreground">{t('batch:eligible.unit', { count: data.eligible })}</p>
                </div>
                {data.eligibleTotal > data.eligible ? (
                  <p className="text-sm text-muted-foreground" data-testid="batch-cap">
                    {t('batch:eligible.cap', {
                      max: formatNumber(data.maxSize, language),
                      rest: formatNumber(data.eligibleTotal - data.eligible, language),
                    })}
                  </p>
                ) : null}
                {data.truncated ? (
                  <p className="flex items-start gap-2 text-sm text-warning" data-testid="batch-truncated">
                    <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                    {t('batch:eligible.truncated', { count: data.scanned })}
                  </p>
                ) : null}
                <Rule />
              </div>
              {rows.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold" data-testid="batch-need-person">
                    {t('batch:eligible.needPerson', { count: needPerson })}
                  </h3>
                  <ReasonList rows={rows} />
                  <p className="text-xs text-muted-foreground">{t('batch:eligible.needPersonHint')}</p>
                </div>
              ) : (
                <p className="flex items-start gap-2 text-sm text-muted-foreground">
                  <CircleCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                  {t('batch:eligible.count', { count: data.eligible })}
                </p>
              )}
            </div>
            {error ? (
              <p className="text-sm text-destructive" data-testid="batch-draw-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-3 border-t pt-4">
              <Button className="touch-min" data-testid="batch-draw" disabled={drawing} size="lg" onClick={onDraw}>
                <Dices aria-hidden className="mr-2 h-4 w-4" />
                {drawing ? t('batch:sample.drawing') : t('batch:sample.draw', { count: data.sampleSize })}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </StepFrame>
  );
}
