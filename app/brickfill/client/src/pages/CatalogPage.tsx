import { useMemo, useState } from 'react';
import { useTranslation } from '../i18n/react';
import { Link, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  Checkbox,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { AlertCircle, ArrowRight, ChevronLeft, ChevronRight, Search, SlidersHorizontal, Sparkles } from 'lucide-react';
import { PageHeader, RefreshButton } from '../components/PageHeader';
import { EnrichDialog } from '../components/EnrichDialog';
import { EnrichmentBanner } from '../components/EnrichmentBanner';
import { QualityInfo } from '../components/QualityInfo';
import { StatusBadge } from '../components/StatusBadge';
import { queryErrorText } from '../lib/api-errors';
import { useCatalogQuery } from '../lib/catalog-query';
import { formatDate, formatNumber, formatPercent } from '../lib/formatters';
import { issueTitle } from '../lib/issues';
import { CategoryCombobox } from '../components/CategoryCombobox';
import { categoryOptions, type CategoryOption, type CategoryTreeRow } from '../lib/category-tree';
import { useTemplateMatches } from '../lib/editors';
import { useAppConfig } from '../lib/app-config';
import { useEnrichmentRequests, type EnrichmentRequest } from '../lib/enrichment';

const NO_PARAMETERS = {};

const PAGE_SIZES = [25, 50, 100];
/** Review filter of the catalog: ENRICHED keeps every product enriched at least once, approved ones included. */
const REVIEW_FILTERS = ['ENRICHED', 'APPROVED', 'REJECTED', 'IN_REVIEW', 'AWAITING'] as const;
const SORTS = [
  { value: 'queue', label: 'catalog:sort.queue' },
  { value: 'quality_asc', label: 'catalog:sort.qualityAsc' },
  { value: 'quality_desc', label: 'catalog:sort.qualityDesc' },
] as const;
/** Decisions saved by a reviewer, shown next to the status the enrichment job gave the product. */
const DECISIONS = new Set(['IN_REVIEW', 'APPROVED', 'REJECTED']);

/** A product never enriched has no quality or coverage yet: a dash, not a measured 0%. */
function measured(product: { status: string }, value: number | null | undefined) {
  return product.status === 'PENDING' ? '—' : formatPercent(value);
}

export function CatalogPage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  // The box edits `searchInput`; only Enter commits it to `search`, which drives the query.
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(searchParams.get('status') ?? '');
  const [review, setReview] = useState(searchParams.get('review') ?? '');
  const [category, setCategory] = useState('');
  const [issue, setIssue] = useState(searchParams.get('issue') ?? '');
  const [sort, setSort] = useState<string>(SORTS[0].value);
  const [refreshToken, setRefreshToken] = useState(() => Date.now());
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [page, setPage] = useState(0);
  // Phones show the search and fold the other filters away; from md they are always visible.
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Enrichment from the list: the GTINs ticked (kept across pages), the confirmation, and what the open runs are doing.
  const { enrichment } = useAppConfig();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [justFinished, setJustFinished] = useState<EnrichmentRequest | null>(null);
  const runs = useEnrichmentRequests(enrichment.enabled, {
    onFinished: (done) => {
      setJustFinished(done[done.length - 1] ?? null);
      setRefreshToken(Date.now()); // the list shows the new status and quality of what was just enriched
    },
  });
  const activeFilters = [status, review, category, issue].filter(Boolean).length + (sort === SORTS[0].value ? 0 : 1);
  const queryParameters = useMemo(
    () => ({
      search,
      status,
      review,
      category,
      issue,
      sort,
      page_size: String(pageSize),
      page_offset: String(page * pageSize),
      refresh_token: String(refreshToken),
    }),
    [search, status, review, category, issue, sort, pageSize, page, refreshToken]
  );
  const query = useCatalogQuery('product_list', queryParameters);
  const { data, loading } = query;
  const error = queryErrorText(query);
  const total = Number(data?.[0]?.total_count ?? 0);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // Any change of the filters starts again from the first page.
  const changeFilter =
    <T,>(setter: (value: T) => void) =>
    (value: T) => {
      setter(value);
      setPage(0);
    };
  const tree = useCatalogQuery('category_tree', NO_PARAMETERS);
  const templateMatches = useTemplateMatches();
  // the product list filters by category name; one choice per name, found by name, id or synonym
  const categoryChoices = useMemo(() => {
    const byName = new Map<string, CategoryOption>();
    for (const option of categoryOptions((tree.data ?? []) as CategoryTreeRow[], 'category', templateMatches)) {
      if (!byName.has(option.name)) byName.set(option.name, option);
    }
    return [...byName.values()];
  }, [templateMatches, tree.data]);
  const issueParameters = useMemo(() => ({ refresh_token: String(refreshToken) }), [refreshToken]);
  const issueCodes = useCatalogQuery('issue_codes', issueParameters);
  const maxSelected = enrichment.maxProducts;
  const selectable = (data ?? []).map((product) => product.ean).filter((ean) => !runs.open.has(ean));
  const pageSelected = selectable.length > 0 && selectable.every((ean) => selected.includes(ean));
  const toggle = (ean: string) =>
    setSelected((current) =>
      current.includes(ean)
        ? current.filter((item) => item !== ean)
        : current.length >= maxSelected
          ? current
          : [...current, ean]
    );
  const togglePage = () =>
    setSelected((current) =>
      pageSelected
        ? current.filter((ean) => !selectable.includes(ean))
        : [...current, ...selectable.filter((ean) => !current.includes(ean))].slice(0, maxSelected)
    );
  /** Ticking is for the products that can be enriched now; one already running cannot be picked again. */
  const rowCheckbox = (product: { ean: string; display_title: string }) =>
    enrichment.enabled ? (
      <Checkbox
        aria-label={t('enrichment:select.product', { title: product.display_title })}
        checked={selected.includes(product.ean)}
        className="relative z-10"
        disabled={runs.open.has(product.ean) || (!selected.includes(product.ean) && selected.length >= maxSelected)}
        title={runs.open.has(product.ean) ? t('enrichment:select.busy') : undefined}
        onCheckedChange={() => toggle(product.ean)}
      />
    ) : null;
  const runningBadge = (ean: string) =>
    runs.open.has(ean) ? (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" role="status">
        <Spinner className="h-3 w-3" />
        {t('enrichment:status.RUNNING')}
      </span>
    ) : null;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        actions={<RefreshButton label={t('catalog:refresh')} onClick={() => setRefreshToken(Date.now())} />}
        description={t('catalog:subtitle')}
        title={t('catalog:title')}
      />

      {/* A toolbar right above the table, as in the workspace lists; it wraps instead of overflowing. */}
      <section aria-labelledby="catalog-filters-title" className="grid gap-2 md:flex md:flex-wrap md:items-center">
        <h2 className="sr-only" id="catalog-filters-title">
          {t('catalog:filters.title')}
        </h2>
        <form
          className="relative md:min-w-56 md:max-w-96 md:flex-1"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            changeFilter(setSearch)(searchInput.trim());
          }}
        >
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label={t('catalog:filters.searchLabel')}
            className="pl-9"
            placeholder={t('catalog:filters.searchPlaceholder')}
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
        </form>
        <Button
          aria-controls="catalog-filters"
          aria-expanded={filtersOpen}
          className="justify-between md:hidden"
          variant="outline"
          onClick={() => setFiltersOpen(!filtersOpen)}
        >
          <span className="inline-flex items-center gap-2">
            <SlidersHorizontal aria-hidden className="h-4 w-4" />
            {filtersOpen ? t('catalog:filters.hide') : t('catalog:filters.show')}
          </span>
          {activeFilters ? (
            <span className="text-xs text-muted-foreground">
              {t('catalog:filters.active', { count: activeFilters })}
            </span>
          ) : null}
        </Button>
        <div className={`${filtersOpen ? 'grid' : 'hidden'} gap-2 md:contents`} id="catalog-filters">
          <Select
            value={status || '__all__'}
            onValueChange={(value) => changeFilter(setStatus)(value === '__all__' ? '' : value)}
          >
            <SelectTrigger aria-label={t('catalog:filters.statusLabel')} className="w-full md:w-auto">
              <SelectValue placeholder={t('catalog:filters.allStatuses')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{t('catalog:filters.allStatuses')}</SelectItem>
              <SelectItem value="REVIEW_REQUIRED">{t('common:status.REVIEW_REQUIRED')}</SelectItem>
              <SelectItem value="ENRICHED">{t('common:status.ENRICHED')}</SelectItem>
              <SelectItem value="PENDING">{t('common:status.PENDING')}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={review || '__all__'}
            onValueChange={(value) => changeFilter(setReview)(value === '__all__' ? '' : value)}
          >
            <SelectTrigger aria-label={t('catalog:filters.reviewLabel')} className="w-full md:w-auto">
              <SelectValue placeholder={t('catalog:filters.allReviews')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{t('catalog:filters.allReviews')}</SelectItem>
              {REVIEW_FILTERS.map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`catalog:filters.review.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="w-full md:w-60">
            <CategoryCombobox
              allLabel={t('catalog:filters.allCategories')}
              label={t('catalog:filters.categoryLabel')}
              options={categoryChoices}
              placeholder={t('catalog:filters.allCategories')}
              value={categoryChoices.find((item) => item.name === category)?.id ?? (category || null)}
              onChange={(_value, option) => changeFilter(setCategory)(option?.name ?? '')}
            />
          </div>
          <Select
            value={issue || '__all__'}
            onValueChange={(value) => changeFilter(setIssue)(value === '__all__' ? '' : value)}
          >
            <SelectTrigger aria-label={t('catalog:filters.issueLabel')} className="w-full md:w-auto">
              <SelectValue placeholder={t('catalog:filters.allIssues')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{t('catalog:filters.allIssues')}</SelectItem>
              {issueCodes.data?.map((item) => (
                <SelectItem key={item.issue_code} value={item.issue_code}>
                  {issueTitle(item.issue_code)} ({formatNumber(item.product_count)})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={changeFilter(setSort)}>
            <SelectTrigger aria-label={t('catalog:filters.sortLabel')} className="w-full md:w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SORTS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {t(item.label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setSearch('');
                setSearchInput('');
                setStatus('');
                setReview('');
                setCategory('');
                setIssue('');
                setSort(SORTS[0].value);
                setPage(0);
              }}
            >
              {t('common:actions.clear')}
            </Button>
          </div>
        </div>
      </section>

      {enrichment.enabled ? <EnrichmentBanner justFinished={justFinished} requests={runs.requests} /> : null}

      {selected.length > 0 ? (
        <div
          className="sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-md border bg-card p-3 text-sm shadow-sm"
          role="region"
          aria-label={t('enrichment:select.selected', { count: selected.length })}
        >
          <span className="font-medium">{t('enrichment:select.selected', { count: selected.length })}</span>
          {selected.length >= maxSelected ? (
            <span className="text-xs text-muted-foreground">{t('enrichment:select.limit', { max: maxSelected })}</span>
          ) : null}
          <div className="ml-auto flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
              {t('enrichment:action.clear')}
            </Button>
            <Button size="sm" onClick={() => setConfirming(true)}>
              <Sparkles aria-hidden className="mr-2 h-4 w-4" />
              {t('enrichment:action.enrichSelected', { count: selected.length })}
            </Button>
          </div>
        </div>
      ) : null}
      <EnrichDialog
        eans={confirming ? selected : []}
        onClose={() => setConfirming(false)}
        onStarted={(request) => {
          runs.started(request);
          setJustFinished(null);
          setSelected([]);
        }}
      />

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{t('catalog:loadError')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <Skeleton className="h-96" />
      ) : !data?.length ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>{t('catalog:empty.title')}</EmptyTitle>
            <EmptyDescription>{t('catalog:empty.description')}</EmptyDescription>
            {page > 0 ? (
              <Button variant="outline" onClick={() => setPage(0)}>
                {t('catalog:empty.firstPage')}
              </Button>
            ) : null}
          </EmptyHeader>
        </Empty>
      ) : (
        <Card className="overflow-hidden py-0">
          <CardContent className="p-0 [&_[data-slot=table-container]]:overflow-x-hidden">
            {/* Below 1024px the seven columns no longer fit: each product is a card, the whole card opens it. */}
            <ul aria-label={t('catalog:title')} className="divide-y lg:hidden">
              {data.map((product) => (
                <li
                  className="relative p-4 focus-within:bg-muted/50 hover:bg-muted/50 md:px-6"
                  key={`card-${product.ean}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    {rowCheckbox(product) ? <div className="mt-1">{rowCheckbox(product)}</div> : null}
                    <div className="min-w-0 flex-1">
                      <Link
                        className="line-clamp-2 break-words font-medium after:absolute after:inset-0 focus-visible:outline-none after:focus-visible:ring-2 after:focus-visible:ring-inset after:focus-visible:ring-ring"
                        title={product.display_title}
                        to={`/catalog/${product.ean}`}
                      >
                        {product.display_title}
                      </Link>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('catalog:table.gtin', { gtin: product.ean })}
                        {product.brand ? ` · ${product.brand}` : ''}
                      </p>
                    </div>
                    <ArrowRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
                  </div>
                  {product.category ? (
                    <p className="mt-2 text-sm">
                      {product.category}
                      {product.subcategory ? (
                        <span className="text-muted-foreground"> · {product.subcategory}</span>
                      ) : null}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <StatusBadge status={product.status} />
                    {product.review_status && DECISIONS.has(product.review_status) ? (
                      <StatusBadge status={product.review_status} />
                    ) : null}
                    {runningBadge(product.ean)}
                    {product.status !== 'PENDING' ? (
                      <span className="text-xs text-muted-foreground">
                        {t('catalog:table.issueCounts', {
                          errors: formatNumber(product.error_count),
                          warnings: formatNumber(product.warning_count),
                        })}
                      </span>
                    ) : null}
                  </div>
                  <dl className="mt-3 grid max-w-md grid-cols-3 gap-3 text-sm">
                    <div>
                      <dt className="flex items-center gap-1 text-xs text-muted-foreground">
                        {t('catalog:table.quality')}
                        {/* above the card's link, so it opens the explanation instead of the product */}
                        <span className="relative z-10 inline-flex">
                          <QualityInfo />
                        </span>
                      </dt>
                      <dd className="font-medium tabular-nums">{measured(product, product.quality_score)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('catalog:table.coverage')}</dt>
                      <dd className="font-medium tabular-nums">{measured(product, product.required_coverage)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('catalog:table.updated')}</dt>
                      <dd className="text-xs text-muted-foreground">{formatDate(product.created_at)}</dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
            <div className="hidden lg:block">
              <Table className="table-fixed [&_[data-slot=badge]]:whitespace-normal [&_td]:whitespace-normal [&_th]:whitespace-normal">
                <TableHeader>
                  <TableRow>
                    {enrichment.enabled ? (
                      <TableHead className="w-[4%] pl-4">
                        <Checkbox
                          aria-label={t('enrichment:select.page')}
                          checked={pageSelected}
                          disabled={selectable.length === 0}
                          onCheckedChange={togglePage}
                        />
                      </TableHead>
                    ) : null}
                    <TableHead className={`${enrichment.enabled ? 'w-[27%]' : 'w-[31%] pl-4'}`}>
                      {t('catalog:table.product')}
                    </TableHead>
                    <TableHead className="w-[18%]">{t('catalog:table.category')}</TableHead>
                    <TableHead className="w-[17%]">{t('catalog:table.status')}</TableHead>
                    <TableHead className="w-[10%] text-right">
                      <span className="inline-flex items-center gap-1">
                        {t('catalog:table.quality')}
                        <QualityInfo />
                      </span>
                    </TableHead>
                    <TableHead className="w-[10%] text-right">{t('catalog:table.coverage')}</TableHead>
                    <TableHead className="w-[14%] pr-4 pl-6">{t('catalog:table.updated')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.map((product) => (
                    <TableRow className="relative" key={product.ean}>
                      {enrichment.enabled ? <TableCell className="pl-4">{rowCheckbox(product)}</TableCell> : null}
                      <TableCell className={`min-w-0 overflow-hidden ${enrichment.enabled ? '' : 'pl-4'}`}>
                        <div className="min-w-0 overflow-hidden">
                          {/* the name is the row's link; its hit area covers the whole row */}
                          <Link
                            aria-label={t('catalog:table.openProduct', { title: product.display_title })}
                            className="line-clamp-2 break-words font-medium after:absolute after:inset-0 hover:text-primary hover:underline focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                            title={product.display_title}
                            to={`/catalog/${product.ean}`}
                          >
                            {product.display_title}
                          </Link>
                          <p className="text-xs text-muted-foreground">
                            {t('catalog:table.gtin', { gtin: product.ean })}
                            {product.brand ? ` · ${product.brand}` : ''}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell>
                        <p>{product.category}</p>
                        <p className="text-xs text-muted-foreground">{product.subcategory}</p>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          <StatusBadge status={product.status} />
                          {product.review_status && DECISIONS.has(product.review_status) ? (
                            <StatusBadge status={product.review_status} />
                          ) : null}
                          {runningBadge(product.ean)}
                        </div>
                        {product.status !== 'PENDING' ? (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {t('catalog:table.issueCounts', {
                              errors: formatNumber(product.error_count),
                              warnings: formatNumber(product.warning_count),
                            })}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {measured(product, product.quality_score)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {measured(product, product.required_coverage)}
                      </TableCell>
                      <TableCell className="pr-4 pl-6 text-xs whitespace-nowrap text-muted-foreground">
                        {formatDate(product.created_at)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <nav
              aria-label={t('catalog:pagination.label')}
              className="flex flex-wrap items-center justify-between gap-3 border-t p-4 text-sm"
            >
              <p className="text-muted-foreground" role="status">
                {t('catalog:pagination.showing', {
                  from: formatNumber(page * pageSize + 1),
                  to: formatNumber(page * pageSize + data.length),
                  total: formatNumber(total),
                  count: total,
                })}
              </p>
              {/* on phones the page size and the pager split into two groups that wrap instead of overflowing */}
              <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto">
                <Select
                  value={String(pageSize)}
                  onValueChange={(value) => {
                    setPageSize(Number(value));
                    setPage(0);
                  }}
                >
                  <SelectTrigger aria-label={t('catalog:pagination.pageSizeLabel')} className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PAGE_SIZES.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {t('catalog:pagination.perPage', { size })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex items-center gap-2">
                  <Button
                    aria-label={t('catalog:pagination.previous')}
                    disabled={page === 0}
                    size="icon"
                    variant="outline"
                    onClick={() => setPage(page - 1)}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <span className="min-w-24 text-center tabular-nums">
                    {t('catalog:pagination.page', { page: formatNumber(page + 1), pages: formatNumber(pageCount) })}
                  </span>
                  <Button
                    aria-label={t('catalog:pagination.next')}
                    disabled={page + 1 >= pageCount}
                    size="icon"
                    variant="outline"
                    onClick={() => setPage(page + 1)}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </nav>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
