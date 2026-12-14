import { Link } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { ListChecks, Sparkles, X } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { formatNumber } from '../../lib/formatters';

export interface ScopeSelection {
  matching: number;
  cap: number;
  capped: boolean;
  openCount: number;
}

/**
 * What to say above the list once the whole page is ticked (Gmail): offer every product that matches the filter, or,
 * once chosen, say exactly how many are selected and what was left out. Renders nothing when there is nothing to say.
 */
export function ScopeBanner({
  pageSelected,
  pageCount,
  total,
  scope,
  busy,
  onSelectAll,
}: {
  pageSelected: boolean;
  pageCount: number;
  total: number;
  scope: ScopeSelection | null;
  busy: boolean;
  onSelectAll: () => void;
}) {
  const { t } = useTranslation();
  if (scope) {
    return (
      <div className="rounded-md border bg-muted/60 px-3 py-2 text-sm" data-testid="catalog-scope-banner" role="status">
        {scope.capped
          ? t('catalog:selection.capped', { count: scope.cap, matching: formatNumber(scope.matching) })
          : t('catalog:selection.allSelected', { count: scope.matching - scope.openCount })}
        {scope.openCount > 0 ? (
          <span className="ml-1 text-muted-foreground">
            {t('catalog:selection.leftOut', { count: scope.openCount })}
          </span>
        ) : null}
      </div>
    );
  }
  if (!pageSelected || total <= pageCount) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/60 px-3 py-2 text-sm"
      data-testid="catalog-scope-banner"
      role="status"
    >
      <span>{t('catalog:selection.pageSelected', { count: pageCount })}</span>
      <Button
        className="h-auto p-0 text-sm"
        data-testid="catalog-select-all"
        disabled={busy}
        variant="link"
        onClick={onSelectAll}
      >
        {busy ? t('catalog:selection.selectingAll') : t('catalog:selection.selectAll', { total: formatNumber(total) })}
      </Button>
    </div>
  );
}

/**
 * The floating bar of a selection (Gmail, Apple Photos "Select"): the count, then only the actions that apply to what
 * is selected. Enrich is the one filled button; when it cannot be used the bar says why instead of going silent.
 */
export function SelectionBar({
  count,
  max,
  enrichEnabled,
  canEnrich,
  reviewEan,
  onEnrich,
  onClear,
}: {
  count: number;
  max: number;
  enrichEnabled: boolean;
  /** null while it is not known whether the person may enrich. */
  canEnrich: boolean | null;
  /** The first selected product that waits for a decision, for "Review in sequence"; null when none does. */
  reviewEan: string | null;
  onEnrich: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  if (count === 0) return null;
  return (
    <div
      aria-label={t('catalog:selection.region')}
      className="sticky bottom-4 z-20 mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-3 text-sm shadow-lg max-sm:bottom-[calc(4.5rem+env(safe-area-inset-bottom))]"
      data-testid="catalog-selection-bar"
      role="region"
    >
      <span className="font-semibold tabular-nums">{t('catalog:selection.selected', { count })}</span>
      {count >= max ? (
        <span className="text-xs text-muted-foreground">{t('catalog:selection.limit', { max })}</span>
      ) : null}
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {reviewEan ? (
          <Button asChild size="sm" variant="outline">
            <Link
              data-testid="catalog-selection-review"
              title={t('catalog:selection.reviewTitle')}
              to={`/review/${encodeURIComponent(reviewEan)}`}
            >
              <ListChecks aria-hidden className="h-4 w-4" />
              {t('catalog:selection.review')}
            </Link>
          </Button>
        ) : null}
        {enrichEnabled ? (
          canEnrich === false ? (
            <span className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="catalog-enrich-denied">
              <Button aria-disabled="true" className="pointer-events-none opacity-50" size="sm" tabIndex={-1}>
                <Sparkles aria-hidden className="h-4 w-4" />
                {t('enrichment:action.enrich')}
              </Button>
              {t('catalog:selection.needsRole')}
              <Link className="underline underline-offset-4" to="/team">
                {t('catalog:selection.needsRoleLink')}
              </Link>
            </span>
          ) : (
            <Button data-testid="catalog-enrich" size="sm" onClick={onEnrich}>
              <Sparkles aria-hidden className="h-4 w-4" />
              {t('enrichment:action.enrichSelected', { count })}
            </Button>
          )
        ) : (
          <span className="text-xs text-muted-foreground">{t('catalog:selection.enrichOff')}</span>
        )}
        <Button
          aria-label={t('catalog:selection.clear')}
          data-testid="catalog-selection-clear"
          size="icon"
          title={t('catalog:selection.clear')}
          variant="ghost"
          onClick={onClear}
        >
          <X aria-hidden className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
