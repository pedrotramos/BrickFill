import { Link } from 'react-router';
import {
  Card,
  CardContent,
  Checkbox,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { isBusy, type CatalogProduct } from '../../lib/catalog-query';
import { formatNumber } from '../../lib/formatters';
import { FlagTag } from '../FlagTag';
import { WorkflowBadge } from '../WorkflowBadge';
import { activeFlags, type Workflow } from '../../lib/workflow';
import { fullDate, shortDate } from './format';
import { ProductThumb } from './ProductThumb';

/**
 * Only the flags that ask for something (a failed enrichment, images to check). "Previously enriched" is true for almost
 * every product after the first run, so on a row it would be noise: it stays a filter and the product page's fact.
 */
function ActionFlags({ workflow }: { workflow: Workflow }) {
  const flags = activeFlags(workflow).filter((flag) => flag !== 'previouslyEnriched');
  if (!flags.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 [@media(pointer:coarse)]:[&_a]:relative [@media(pointer:coarse)]:[&_a]:after:absolute [@media(pointer:coarse)]:[&_a]:after:-inset-3 [@media(pointer:coarse)]:[&_a]:after:content-['']">
      {flags.map((flag) => (
        <FlagTag flag={flag} key={flag} workflow={workflow} />
      ))}
    </span>
  );
}

function RequiredCell({ product }: { product: CatalogProduct }) {
  const { t } = useTranslation();
  const { requiredCovered: covered, requiredTotal: total, requiredCoverage: coverage } = product;
  if (covered === null || total === null || total <= 0) {
    return (
      <span className="text-muted-foreground" title={t('catalog:table.requiredNone')}>
        —<span className="sr-only">{t('catalog:table.requiredNone')}</span>
      </span>
    );
  }
  const percent = Math.max(0, Math.min(100, coverage ?? (covered / total) * 100));
  return (
    <span className="inline-flex flex-col items-end gap-1" title={t('catalog:table.requiredValue', { covered, total })}>
      {/* the number first, the meter only as a quick read */}
      <span className="text-sm font-medium tabular-nums">
        {formatNumber(covered)}/{formatNumber(total)}
        <span className="sr-only"> {t('catalog:table.requiredValue', { covered, total })}</span>
      </span>
      <span aria-hidden="true" className="block h-1 w-12 overflow-hidden rounded-full bg-muted">
        <span
          className="block h-full rounded-full"
          style={{
            width: `${percent}%`,
            backgroundColor: percent >= 100 ? 'var(--success)' : 'var(--muted-foreground)',
          }}
        />
      </span>
    </span>
  );
}

function ImagesCell({ product }: { product: CatalogProduct }) {
  const { t } = useTranslation();
  const { count, issueCount } = product.images;
  // ui-spec §4.3: the number with a warning when there is none or some need a look, a check when all is well
  const warn = count === 0 || issueCount > 0;
  const Icon = warn ? TriangleAlert : CircleCheck;
  const name =
    count === 0
      ? t('catalog:table.imagesNone')
      : issueCount > 0
        ? t('catalog:table.imagesIssues', { count: issueCount })
        : t('catalog:table.images', { count });
  return (
    <span
      className={`inline-flex items-center gap-1 text-sm tabular-nums ${warn ? 'text-warning' : ''}`}
      data-testid="catalog-images"
      title={name}
    >
      {formatNumber(count)}
      <Icon
        aria-hidden
        className={`h-3.5 w-3.5 ${warn ? '' : 'text-success'}`}
        data-testid={warn ? 'catalog-images-warning' : undefined}
      />
      <span className="sr-only">{name}</span>
    </span>
  );
}

function ImpactCell({ product }: { product: CatalogProduct }) {
  const { t } = useTranslation();
  if (!product.impact) return <span className="text-muted-foreground">—</span>;
  const score = Math.round(product.impact.score);
  return (
    <span
      className="text-sm font-medium tabular-nums"
      title={
        product.impact.metric
          ? t('catalog:table.impactMetric', { score, metric: product.impact.metric })
          : t('catalog:table.impactValue', { score })
      }
    >
      {formatNumber(score)}
      <span className="sr-only"> {t('catalog:table.impactValue', { score })}</span>
    </span>
  );
}

function ProductName({ product }: { product: CatalogProduct }) {
  const { t } = useTranslation();
  const where = [product.brand, product.category].filter(Boolean).join(' · ');
  return (
    <div className="min-w-0">
      {/* the name is the row's link; its hit area covers the whole row */}
      <Link
        className="line-clamp-2 font-medium break-words after:absolute after:inset-0 hover:underline focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        data-testid={`catalog-open-${product.ean}`}
        title={product.title}
        to={`/review/${encodeURIComponent(product.ean)}`}
      >
        {product.title}
      </Link>
      <p className="mt-0.5 truncate text-xs text-muted-foreground">
        <span className="tabular-nums">{t('catalog:table.gtin', { gtin: product.ean })}</span>
        {where ? ` · ${where}` : ''}
      </p>
    </div>
  );
}

export interface ProductListProps {
  rows: CatalogProduct[];
  signalsAvailable: boolean;
  selected: string[];
  selectionMax: number;
  onToggle: (ean: string) => void;
  pageSelected: boolean;
  onTogglePage: () => void;
  /** The list is being replaced: rows stay, dimmed, until the new ones arrive. */
  busy?: boolean;
}

/**
 * The products as a bordered table from 1024px and a divided list of cards below it (ui-spec §4.3): checkbox, photo,
 * name with brand, GTIN and category, the state tag with its flags, required coverage as a number then a thin meter,
 * images, impact (only with signals) and the day it changed. Numeric columns are right-aligned and tabular.
 */
export function ProductList({
  rows,
  signalsAvailable,
  selected,
  selectionMax,
  onToggle,
  pageSelected,
  onTogglePage,
  busy = false,
}: ProductListProps) {
  const { t } = useTranslation();
  const picked = new Set(selected);
  const checkbox = (product: CatalogProduct) => {
    const running = isBusy(product);
    const atCap = !picked.has(product.ean) && picked.size >= selectionMax;
    return (
      <Checkbox
        aria-label={t('catalog:table.selectRow', { title: product.title })}
        checked={picked.has(product.ean)}
        className="touch-target relative z-10 [@media(pointer:coarse)]:size-[22px]"
        data-testid={`catalog-select-${product.ean}`}
        disabled={running || atCap}
        title={
          running ? t('catalog:table.busy') : atCap ? t('catalog:selection.limit', { max: selectionMax }) : undefined
        }
        onCheckedChange={() => onToggle(product.ean)}
      />
    );
  };
  const selectable = rows.some((product) => !isBusy(product));

  return (
    <Card
      aria-busy={busy}
      className={`overflow-hidden py-0 transition-opacity ${busy ? 'opacity-60' : ''}`}
      data-testid="catalog-results"
    >
      <CardContent className="p-0 [&_[data-slot=table-container]]:overflow-x-hidden">
        <ul aria-label={t('catalog:table.label')} className="divide-y lg:hidden" data-testid="catalog-cards">
          {rows.map((product) => (
            <li
              className="relative flex items-start gap-3 p-4 focus-within:bg-muted/50 hover:bg-muted/50"
              key={product.ean}
            >
              <span className="mt-2.5">{checkbox(product)}</span>
              <ProductThumb size={48} url={product.images.primaryThumbUrl} />
              <div className="min-w-0 flex-1 space-y-2">
                <ProductName product={product} />
                <div className="flex flex-wrap items-center gap-1.5">
                  <WorkflowBadge state={product.workflow?.state} />
                  {product.workflow ? <ActionFlags workflow={product.workflow} /> : null}
                </div>
                <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <dt>{t('catalog:table.required')}</dt>
                    <dd className="text-foreground">
                      <RequiredCell product={product} />
                    </dd>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <dt>{t('catalog:table.images')}</dt>
                    <dd className="text-foreground">
                      <ImagesCell product={product} />
                    </dd>
                  </div>
                  {signalsAvailable ? (
                    <div className="flex items-center gap-1.5">
                      <dt>{t('catalog:table.impact')}</dt>
                      <dd className="text-foreground">
                        <ImpactCell product={product} />
                      </dd>
                    </div>
                  ) : null}
                  <div className="flex items-center gap-1.5">
                    <dt>{t('catalog:table.updated')}</dt>
                    <dd title={fullDate(product.updatedAt)}>{shortDate(product.updatedAt)}</dd>
                  </div>
                </dl>
              </div>
            </li>
          ))}
        </ul>

        <div className="hidden lg:block">
          <Table className="table-fixed [&_td]:whitespace-normal [&_th]:whitespace-normal [&_th]:[overflow-wrap:anywhere]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-12 pl-4">
                  <Checkbox
                    aria-label={t('catalog:table.selectPage')}
                    className="touch-target"
                    checked={pageSelected}
                    data-testid="catalog-select-page"
                    disabled={!selectable}
                    onCheckedChange={onTogglePage}
                  />
                </TableHead>
                <TableHead>{t('catalog:table.product')}</TableHead>
                <TableHead className="w-44">{t('catalog:table.state')}</TableHead>
                <TableHead className="w-24 text-right">{t('catalog:table.required')}</TableHead>
                <TableHead className="w-20 text-right">{t('catalog:table.images')}</TableHead>
                {signalsAvailable ? (
                  <TableHead className="w-20 text-right" data-testid="catalog-impact-header">
                    {t('catalog:table.impact')}
                  </TableHead>
                ) : null}
                <TableHead className="w-24 pr-4 text-right">{t('catalog:table.updated')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((product) => (
                <TableRow
                  className="relative"
                  data-state={picked.has(product.ean) ? 'selected' : undefined}
                  data-testid={`catalog-row-${product.ean}`}
                  key={product.ean}
                >
                  <TableCell className="pl-4">{checkbox(product)}</TableCell>
                  <TableCell className="min-w-0">
                    <div className="flex items-center gap-3">
                      <ProductThumb url={product.images.primaryThumbUrl} />
                      <ProductName product={product} />
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      <WorkflowBadge state={product.workflow?.state} />
                      {product.workflow ? <ActionFlags workflow={product.workflow} /> : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <RequiredCell product={product} />
                  </TableCell>
                  <TableCell className="text-right">
                    <ImagesCell product={product} />
                  </TableCell>
                  {signalsAvailable ? (
                    <TableCell className="text-right">
                      <ImpactCell product={product} />
                    </TableCell>
                  ) : null}
                  <TableCell
                    className="pr-4 text-right text-xs whitespace-nowrap text-muted-foreground"
                    title={fullDate(product.updatedAt)}
                  >
                    {shortDate(product.updatedAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

/** Ten rows shaped like the final ones (ui-spec §4.12), shown after 150 ms. */
export function ProductListSkeleton() {
  return (
    <Card aria-hidden="true" className="overflow-hidden py-0" data-testid="catalog-skeleton">
      <CardContent className="divide-y p-0">
        {Array.from({ length: 10 }, (_, index) => (
          <div className="flex items-center gap-3 px-4 py-3" key={index}>
            <Skeleton className="size-4 rounded-sm" />
            <Skeleton className="size-10 rounded-md" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-2/5" />
              <Skeleton className="h-3 w-1/4" />
            </div>
            <Skeleton className="hidden h-5 w-28 sm:block" />
            <Skeleton className="hidden h-4 w-12 lg:block" />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
