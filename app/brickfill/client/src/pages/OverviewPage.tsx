import { useState } from 'react';
import { Link } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertCircle, ArrowRight, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { FlowBar } from '../components/catalog/FlowBar';
import { clockTime } from '../components/catalog/format';
import { ProductThumb } from '../components/catalog/ProductThumb';
import { ResumeCard } from '../components/catalog/ResumeCard';
import { useDelayedFlag } from '../components/catalog/useDelayedFlag';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { WorkflowBadge } from '../components/WorkflowBadge';
import {
  isStale,
  reviewFirstMode,
  useCatalogOverview,
  useQueueSummary,
  type CatalogOverview,
} from '../lib/catalog-query';
import { catalogHref } from '../lib/catalog-url';
import { formatNumber, formatPercent } from '../lib/formatters';

function QueueCard({ overview }: { overview: CatalogOverview }) {
  const { t } = useTranslation();
  const total = overview.queue.total;
  return (
    <Card className="gap-1 py-5" data-testid="overview-queue">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('overview:queue.heading')}</CardTitle>
      </CardHeader>
      <CardContent className="px-5">
        <Link
          className="touch-min inline-flex items-baseline gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          data-testid="overview-queue-link"
          to={catalogHref({ tab: 'review' })}
        >
          <span className="text-4xl leading-none font-semibold tabular-nums">{formatNumber(total)}</span>
          <span className="text-sm text-muted-foreground">{t('overview:queue.label', { count: total })}</span>
        </Link>
      </CardContent>
    </Card>
  );
}

function ReviewFirstCard({ overview }: { overview: CatalogOverview }) {
  const { t } = useTranslation();
  const mode = reviewFirstMode(overview);
  return (
    <Card className="gap-3 py-5" data-testid="overview-review-first">
      <div className="flex items-center justify-between gap-3 px-5">
        <CardTitle className="text-sm font-semibold">
          {mode === 'impact' ? t('overview:reviewFirst.headingImpact') : t('overview:reviewFirst.headingOldest')}
        </CardTitle>
        <Link
          className="touch-min inline-flex items-center gap-1 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          data-testid="overview-review-first-all"
          to={catalogHref({ tab: 'review', ...(mode === 'impact' ? { sort: 'impact' as const } : {}) })}
        >
          {t('overview:reviewFirst.seeAll')}
          <ArrowRight aria-hidden className="h-3.5 w-3.5" />
        </Link>
      </div>
      <CardContent className="px-0">
        {overview.reviewFirst.length ? (
          <ul className="divide-y border-y" data-testid="overview-review-first-list">
            {overview.reviewFirst.map((product) => (
              <li
                className="relative flex items-center gap-3 px-5 py-2.5 focus-within:bg-muted/50 hover:bg-muted/50"
                key={product.ean}
              >
                <ProductThumb url={product.images.primaryThumbUrl} />
                <div className="min-w-0 flex-1">
                  <Link
                    aria-label={t('overview:reviewFirst.openTitle', { title: product.title })}
                    className="line-clamp-1 font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                    title={product.title}
                    to={`/review/${encodeURIComponent(product.ean)}`}
                  >
                    {product.title}
                  </Link>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <WorkflowBadge state={product.workflow?.state} />
                    {product.impact ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('overview:reviewFirst.impact', { score: Math.round(product.impact.score) })}
                      </span>
                    ) : null}
                  </div>
                </div>
                <span aria-hidden="true" className="flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
                  {t('overview:reviewFirst.open')}
                  <ArrowRight className="h-3.5 w-3.5" />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-5 text-sm text-muted-foreground">{t('overview:reviewFirst.empty')}</p>
        )}
        {mode === 'oldest' ? (
          <p
            className="flex items-start gap-2 px-5 pt-3 text-xs text-muted-foreground"
            data-testid="overview-no-signals-hint"
          >
            <Info aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {t('overview:reviewFirst.hintNoSignals')}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ExceptionsCard({ overview }: { overview: CatalogOverview }) {
  const { t } = useTranslation();
  return (
    <Card className="gap-2 py-5" data-testid="overview-exceptions">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('overview:exceptions.heading')}</CardTitle>
        <p className="text-xs text-muted-foreground">{t('overview:exceptions.description')}</p>
      </CardHeader>
      <CardContent className="px-5">
        {overview.exceptions.length ? (
          <ul className="divide-y">
            {overview.exceptions.map((item) => (
              <li key={item.code}>
                {/* the failed products keep their state, so the runs screen (not a catalog filter) is where they are */}
                <Link
                  className="touch-min -mx-2 flex items-center gap-2 rounded-md px-2 py-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  data-testid={`overview-exception-${item.code}`}
                  title={t('overview:exceptions.open')}
                  to="/runs"
                >
                  <TriangleAlert aria-hidden className="h-4 w-4 shrink-0 text-destructive" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{item.code}</span>
                  <span className="text-sm font-medium tabular-nums">
                    {t('overview:exceptions.count', { count: item.count })}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleCheck aria-hidden className="h-4 w-4 text-success" />
            {t('overview:exceptions.empty')}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const MAX_CATEGORIES = 8;

function CoverageCard({ overview }: { overview: CatalogOverview }) {
  const { t } = useTranslation();
  const rows = overview.coverage.slice(0, MAX_CATEGORIES);
  return (
    <Card className="gap-2 py-5" data-testid="overview-coverage">
      <CardHeader className="px-5">
        <CardTitle className="text-sm font-semibold">{t('overview:coverage.heading')}</CardTitle>
        <p className="text-xs text-muted-foreground">{t('overview:coverage.description')}</p>
      </CardHeader>
      <CardContent className="px-5">
        {rows.length ? (
          <ul className="space-y-1">
            {rows.map((row) => {
              const name = row.category || t('overview:coverage.uncategorized');
              const coverage = row.averageCoverage;
              const percent = coverage === null ? 0 : Math.max(0, Math.min(100, coverage));
              const body = (
                <>
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate text-sm font-medium">{name}</span>
                    <span className="shrink-0 text-sm font-medium tabular-nums">
                      {coverage === null ? '—' : formatPercent(coverage)}
                      <span className="sr-only">
                        {coverage === null
                          ? t('overview:coverage.none')
                          : t('overview:coverage.value', { category: name, coverage: formatPercent(coverage) })}
                      </span>
                    </span>
                  </span>
                  <span aria-hidden="true" className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full rounded-full bg-foreground/60" style={{ width: `${percent}%` }} />
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground tabular-nums">
                    {t('overview:coverage.enriched', {
                      enriched: formatNumber(row.enriched),
                      products: formatNumber(row.products),
                    })}
                  </span>
                </>
              );
              return (
                <li key={row.category || '__none__'}>
                  <Link
                    className="-mx-2 block rounded-md px-2 py-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    data-testid="overview-coverage-row"
                    to={row.category ? catalogHref({ category: row.category }) : catalogHref()}
                  >
                    {body}
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t('overview:coverage.empty')}</p>
        )}
      </CardContent>
    </Card>
  );
}

function OverviewSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]"
      data-testid="overview-skeleton"
    >
      <div className="space-y-4">
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-72 rounded-xl" />
        <Skeleton className="h-56 rounded-xl" />
      </div>
      <div className="space-y-4">
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-60 rounded-xl" />
        <Skeleton className="h-36 rounded-xl" />
      </div>
    </div>
  );
}

/**
 * Today (ui-spec §4.2): continue where you left off, the queue, where every product is, what to review first, what
 * failed, and coverage by category. At most five figures above the fold, and every number links to the catalog filtered
 * to what it counts.
 */
export function OverviewPage() {
  const { t } = useTranslation();
  const [refreshToken, setRefreshToken] = useState(() => Date.now());
  const overview = useCatalogOverview(refreshToken);
  const queue = useQueueSummary(refreshToken);
  const { data, loading, error } = overview;
  const showSkeleton = useDelayedFlag(loading && !data);
  const time = clockTime(data?.updatedAt);
  const stale = data ? isStale(data.updatedAt, refreshToken) : false;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        actions={
          <>
            <p className="text-xs text-muted-foreground" data-testid="overview-freshness">
              {time ? t('overview:updatedAt', { time }) : t('overview:notUpdated')}
            </p>
            <RefreshButton busy={loading} label={t('overview:refresh')} onClick={() => setRefreshToken(Date.now())} />
          </>
        }
        description={t('overview:subtitle')}
        title={t('overview:title')}
      />

      {stale && time ? (
        <Alert data-testid="overview-stale" role="status">
          <TriangleAlert aria-hidden className="h-4 w-4 text-warning" />
          <AlertDescription>{t('overview:stale', { time })}</AlertDescription>
        </Alert>
      ) : null}

      {error && !data ? (
        <Alert data-testid="overview-error" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{t('overview:loadError')}</AlertTitle>
          <AlertDescription>
            <p>{error.message}</p>
            <Button className="mt-2" size="sm" variant="outline" onClick={() => setRefreshToken(Date.now())}>
              {t('overview:retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : !data ? (
        showSkeleton ? (
          <OverviewSkeleton />
        ) : (
          <div className="min-h-96" />
        )
      ) : data.total === 0 ? (
        <Empty className="border" data-testid="overview-empty">
          <EmptyHeader>
            <EmptyTitle>{t('overview:empty.title')}</EmptyTitle>
            <EmptyDescription>{t('overview:empty.description')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="min-w-0 space-y-4">
            <ResumeCard
              nextEan={data.queue.nextEan}
              queueTotal={data.queue.total}
              resume={queue.data?.resume ?? null}
            />
            <ReviewFirstCard overview={data} />
            <CoverageCard overview={data} />
          </div>
          <div className="min-w-0 space-y-4">
            <QueueCard overview={data} />
            <FlowBar overview={data} />
            <ExceptionsCard overview={data} />
          </div>
        </div>
      )}
    </div>
  );
}
