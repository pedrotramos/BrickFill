import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@databricks/appkit-ui/react';
import { AlertCircle, Info } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { CatalogGallery, CatalogViewToggle } from '../components/catalog/CatalogGallery';
import { CatalogToolbar } from '../components/catalog/CatalogToolbar';
import { ProductList, ProductListSkeleton } from '../components/catalog/ProductList';
import { ScopeBanner, SelectionBar, type ScopeSelection } from '../components/catalog/SelectionBar';
import { useCanEnrich } from '../components/catalog/useCanEnrich';
import { useDelayedFlag } from '../components/catalog/useDelayedFlag';
import { EnrichDialog } from '../components/EnrichDialog';
import { EnrichmentBanner } from '../components/EnrichmentBanner';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { useAppConfig } from '../lib/app-config';
import {
  createRequestGuard,
  deselectEans,
  isBusy,
  selectAllMatching,
  selectEans,
  toggleEan,
  useCatalogProducts,
  useCatalogQuery,
} from '../lib/catalog-query';
import {
  DEFAULT_CATALOG_VIEW,
  activeFilters,
  parseCatalogSearch,
  serializeCatalogView,
  isCurrentAddress,
  type CatalogView,
} from '../lib/catalog-url';
import { categoryOptions, type CategoryOption, type CategoryTreeRow } from '../lib/category-tree';
import { useTemplateMatches } from '../lib/editors';
import { useEnrichmentRequests, type EnrichmentRequest } from '../lib/enrichment';
import { formatNumber } from '../lib/formatters';
import { REVIEW_PENDING_STATES } from '../lib/workflow';

const NO_PARAMETERS = {};

/**
 * The catalog (ui-spec §4.3): seven state tabs with counts, the filters of the view in the URL (a link reproduces it),
 * the products as a table with photos, scope selection across everything a filter matches, and the selection bar that
 * starts an enrichment. The workflow state of every row is the server's; nothing is derived here.
 */
export function CatalogPage() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = useMemo(() => parseCatalogSearch(searchParams), [searchParams]);
  const [refreshToken, setRefreshToken] = useState(() => Date.now());
  const products = useCatalogProducts(view, refreshToken);
  const { enrichment } = useAppConfig();
  const canEnrich = useCanEnrich();

  const goTo = (next: CatalogView, replace = false) => {
    const query = serializeCatalogView(next);
    // one click can reach here twice before the router has moved: the second push of the same address is dropped, so
    // one press of Back leaves the view
    if (isCurrentAddress(query, window.location.search)) return;
    setSearchParams(new URLSearchParams(query), { replace });
  };

  // sorting by impact needs signal data: a link that carries it to a catalog without any falls back, and says so
  const [impactNotice, setImpactNotice] = useState(false);
  const signalsRefused = products.error?.code === 'SIGNALS_UNAVAILABLE';
  useEffect(() => {
    if (signalsRefused && view.sort === 'impact') {
      setImpactNotice(true);
      goTo({ ...view, sort: DEFAULT_CATALOG_VIEW.sort }, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signalsRefused, view.sort]);

  // selection: GTINs kept across loads and filters; "all matching" is a scope over the current filter only
  const [selected, setSelected] = useState<string[]>([]);
  const [scope, setScope] = useState<ScopeSelection | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selectFailed, setSelectFailed] = useState(false);
  const filterKey = serializeCatalogView({ ...view, sort: DEFAULT_CATALOG_VIEW.sort, view: DEFAULT_CATALOG_VIEW.view });
  // a select-all in flight belongs to the filter it started on: any change of it, a hand pick or leaving drops its answer
  const selectGuard = useRef(createRequestGuard());
  const selectAbort = useRef<AbortController | null>(null);
  const dropSelectAll = () => {
    selectGuard.current.invalidate();
    selectAbort.current?.abort();
    selectAbort.current = null;
    setSelecting(false);
  };
  useEffect(() => {
    setScope(null);
    dropSelectAll();
  }, [filterKey]);
  useEffect(() => () => dropSelectAll(), []);

  const [confirming, setConfirming] = useState(false);
  const [justFinished, setJustFinished] = useState<EnrichmentRequest | null>(null);
  const runs = useEnrichmentRequests(enrichment.enabled, {
    onFinished: (done) => {
      setJustFinished(done[done.length - 1] ?? null);
      setRefreshToken(Date.now()); // the list shows the new state of what was just enriched
    },
  });

  const max = enrichment.maxProducts;
  const selectable = products.rows.filter((product) => !isBusy(product)).map((product) => product.ean);
  const pageSelected = selectable.length > 0 && selectable.every((ean) => selected.includes(ean));
  const toggle = (ean: string) => {
    dropSelectAll();
    setScope(null);
    setSelected((current) => toggleEan(current, ean, max));
  };
  const togglePage = () => {
    dropSelectAll();
    setScope(null);
    setSelected((current) => (pageSelected ? deselectEans(current, selectable) : selectEans(current, selectable, max)));
  };
  const selectAll = () => {
    dropSelectAll();
    const token = selectGuard.current.next();
    const controller = new AbortController();
    selectAbort.current = controller;
    setSelecting(true);
    setSelectFailed(false);
    selectAllMatching(view, controller.signal)
      .then((result) => {
        if (!selectGuard.current.isCurrent(token)) return;
        setSelected(result.eans.slice(0, max));
        setScope({
          matching: result.matching,
          cap: result.cap || max,
          capped: result.capped,
          openCount: result.openCount,
        });
        setSelecting(false);
      })
      .catch(() => {
        if (!selectGuard.current.isCurrent(token)) return;
        setSelectFailed(true);
        setSelecting(false);
      });
  };
  const clearSelection = () => {
    dropSelectAll();
    setSelected([]);
    setScope(null);
  };
  const waiting = new Set<string>(REVIEW_PENDING_STATES);
  const reviewEan =
    selected.find((ean) => {
      const row = products.rows.find((product) => product.ean === ean);
      return row?.workflow ? waiting.has(row.workflow.state) : scope !== null && view.tab === 'review';
    }) ?? null;

  const tree = useCatalogQuery('category_tree', NO_PARAMETERS);
  const templateMatches = useTemplateMatches();
  // the list filters by category name: one choice per name, found by name, id or synonym
  const categories = useMemo(() => {
    const byName = new Map<string, CategoryOption>();
    for (const option of categoryOptions((tree.data ?? []) as CategoryTreeRow[], 'category', templateMatches)) {
      if (!byName.has(option.name)) byName.set(option.name, option);
    }
    return [...byName.values()];
  }, [templateMatches, tree.data]);

  const filters = activeFilters(view);
  const firstLoad = products.loading && products.rows.length === 0;
  const showSkeleton = useDelayedFlag(firstLoad);
  const failed = products.error !== null && !signalsRefused;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        actions={
          <>
            <CatalogViewToggle value={view.view} onChange={(next) => goTo({ ...view, view: next })} />
            <RefreshButton
              busy={products.loading}
              label={t('catalog:refresh')}
              onClick={() => setRefreshToken(Date.now())}
            />
          </>
        }
        description={t('catalog:subtitle')}
        title={t('catalog:title')}
      />

      <CatalogToolbar
        categories={categories}
        signalsAvailable={products.signalsAvailable}
        subs={products.subs}
        tabs={products.tabs}
        view={view}
        onChange={(next) => goTo(next)}
      >
        {enrichment.enabled ? <EnrichmentBanner justFinished={justFinished} requests={runs.requests} /> : null}

        {impactNotice ? (
          <Alert role="status">
            <Info className="h-4 w-4" />
            <AlertDescription>{t('catalog:sort.impactUnavailable')}</AlertDescription>
          </Alert>
        ) : null}

        <ScopeBanner
          busy={selecting}
          pageCount={selectable.length}
          pageSelected={pageSelected}
          scope={scope}
          total={products.total}
          onSelectAll={selectAll}
        />
        {selectFailed ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{t('catalog:selection.failed')}</AlertDescription>
          </Alert>
        ) : null}

        {failed ? (
          <Alert variant="destructive" data-testid="catalog-error">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('catalog:error.title')}</AlertTitle>
            <AlertDescription>
              <p>{products.error?.message}</p>
              <Button className="mt-2" size="sm" variant="outline" onClick={() => setRefreshToken(Date.now())}>
                {t('catalog:error.retry')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : firstLoad ? (
          showSkeleton ? (
            <ProductListSkeleton />
          ) : (
            <div className="min-h-64" />
          )
        ) : products.rows.length === 0 ? (
          products.tabs.all === 0 && filters.length === 0 ? (
            <Empty className="border" data-testid="catalog-not-synced">
              <EmptyHeader>
                <EmptyTitle>{t('catalog:notSynced.title')}</EmptyTitle>
                <EmptyDescription>{t('catalog:notSynced.description')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Empty className="border" data-testid="catalog-empty">
              <EmptyHeader>
                <EmptyTitle>{t('catalog:empty.title')}</EmptyTitle>
                <EmptyDescription>
                  {filters.length
                    ? t('catalog:empty.description', { count: filters.length })
                    : t('catalog:empty.noFilters')}
                </EmptyDescription>
                {filters.length ? (
                  <Button variant="outline" onClick={() => goTo({ ...DEFAULT_CATALOG_VIEW, sort: view.sort })}>
                    {t('catalog:empty.clear')}
                  </Button>
                ) : null}
              </EmptyHeader>
            </Empty>
          )
        ) : (
          <>
            {view.view === 'gallery' ? (
              <CatalogGallery
                busy={products.loading}
                pageSelected={pageSelected}
                rows={products.rows}
                selected={selected}
                selectionMax={max}
                onToggle={toggle}
                onTogglePage={togglePage}
              />
            ) : (
              <ProductList
                busy={products.loading}
                pageSelected={pageSelected}
                rows={products.rows}
                selected={selected}
                selectionMax={max}
                signalsAvailable={products.signalsAvailable}
                onToggle={toggle}
                onTogglePage={togglePage}
              />
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <p className="text-muted-foreground tabular-nums" data-testid="catalog-showing">
                {t('catalog:list.showing', {
                  count: products.total,
                  shown: formatNumber(products.rows.length),
                  total: formatNumber(products.total),
                })}
              </p>
              {products.nextCursor ? (
                <Button
                  data-testid="catalog-load-more"
                  disabled={products.loadingMore}
                  variant="outline"
                  onClick={products.loadMore}
                >
                  {products.loadingMore ? t('catalog:list.loadingMore') : t('catalog:list.loadMore')}
                </Button>
              ) : null}
            </div>
          </>
        )}

        <p className="sr-only" role="status">
          {products.loading ? t('catalog:status.loading') : t('catalog:status.loaded', { count: products.total })}
        </p>
        {selected.length === 0 && products.rows.length > 0 && enrichment.enabled && canEnrich !== false ? (
          <p className="text-xs text-muted-foreground">{t('catalog:selection.pick')}</p>
        ) : null}
      </CatalogToolbar>

      <SelectionBar
        canEnrich={canEnrich}
        count={selected.length}
        enrichEnabled={enrichment.enabled}
        max={max}
        reviewEan={reviewEan}
        onClear={clearSelection}
        onEnrich={() => setConfirming(true)}
      />
      <EnrichDialog
        eans={confirming ? selected : []}
        onClose={() => setConfirming(false)}
        onStarted={(request) => {
          runs.started(request);
          setJustFinished(null);
          clearSelection();
        }}
      />
    </div>
  );
}
