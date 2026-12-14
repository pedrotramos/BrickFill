import { useState } from 'react';
import { Link } from 'react-router';
import { Check, Package, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { isBusy, type CatalogProduct } from '../../lib/catalog-query';
import { CATALOG_VIEWS, type CatalogView } from '../../lib/catalog-url';
import { formatNumber } from '../../lib/formatters';
import { altText } from '../images/alt-text';
import { ChoiceRows } from '../images/ChoiceRows';
import { TOUCH_BUTTON } from '../images/touch';
import { WorkflowBadge } from '../WorkflowBadge';

type ViewName = CatalogView['view'];

/** The List | Gallery switch of the catalog (ui-spec §4.3). The choice lives in the URL, so a link reproduces it. */
export function CatalogViewToggle({ value, onChange }: { value: ViewName; onChange: (view: ViewName) => void }) {
  const { t } = useTranslation();
  return (
    <ChoiceRows<ViewName>
      choices={CATALOG_VIEWS.map((view) => ({
        value: view,
        label: view === 'list' ? t('images:gallery.list') : t('images:gallery.title'),
        testId: `catalog-view-${view}`,
      }))}
      label={t('images:gallery.toggle')}
      layout="segments"
      value={value}
      onChange={onChange}
    />
  );
}

/** A 44 px target around a small visible box: the whole circle is the button, so a thumb never misses it. */
function SelectToggle({
  checked,
  disabled,
  label,
  title,
  testId,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  title?: string;
  testId: string;
  onToggle: () => void;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={`${TOUCH_BUTTON} grid size-11 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed`}
      data-testid={testId}
      disabled={disabled}
      role="checkbox"
      title={title}
      type="button"
      onClick={onToggle}
    >
      <span
        aria-hidden
        className={`grid size-5 place-items-center rounded-md border shadow-sm ${
          checked ? 'border-primary bg-primary text-primary-foreground' : 'border-foreground/40 bg-background'
        } ${disabled ? 'opacity-50' : ''}`}
      >
        {checked ? <Check className="size-3.5" strokeWidth={3} /> : null}
      </span>
    </button>
  );
}

function Photo({ url, alt }: { url: string | null; alt: string }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  if (!url || failed) {
    return (
      <span
        className="flex size-full flex-col items-center justify-center gap-1 bg-muted text-xs text-muted-foreground"
        data-testid="gallery-photo-placeholder"
      >
        <Package aria-hidden className="size-6" strokeWidth={1.5} />
        {t('images:gallery.noPhoto')}
      </span>
    );
  }
  return (
    <img
      alt={alt}
      className="size-full bg-white object-contain"
      data-testid="gallery-photo"
      decoding="async"
      height={320}
      loading="lazy"
      src={url}
      width={320}
      onError={() => setFailed(true)}
    />
  );
}

export interface CatalogGalleryProps {
  rows: CatalogProduct[];
  selected: string[];
  selectionMax: number;
  onToggle: (ean: string) => void;
  pageSelected: boolean;
  onTogglePage: () => void;
  busy?: boolean;
}

/**
 * The catalog as a wall of photos (Airbnb, Photos): square tiles of the primary image with the name and the state, a
 * corner badge where the images need a look, the same selection as the list. A tile opens the review of that product.
 */
export function CatalogGallery({
  rows,
  selected,
  selectionMax,
  onToggle,
  pageSelected,
  onTogglePage,
  busy = false,
}: CatalogGalleryProps) {
  const { t, i18n } = useTranslation();
  const picked = new Set(selected);
  const selectable = rows.some((product) => !isBusy(product));
  return (
    <div aria-busy={busy} className={busy ? 'opacity-60' : ''} data-testid="catalog-gallery">
      <div className="mb-2 flex items-center gap-1">
        <SelectToggle
          checked={pageSelected}
          disabled={!selectable}
          label={t('catalog:table.selectPage')}
          testId="catalog-select-page"
          onToggle={onTogglePage}
        />
        <span className="text-sm text-muted-foreground">{t('catalog:table.selectPage')}</span>
      </div>
      <ul
        aria-label={t('catalog:table.label')}
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
        data-testid="catalog-gallery-grid"
      >
        {rows.map((product) => {
          const running = isBusy(product);
          const atCap = !picked.has(product.ean) && picked.size >= selectionMax;
          const { count, issueCount } = product.images;
          const needsLook = count === 0 || issueCount > 0;
          const imageText =
            count === 0
              ? t('catalog:table.imagesNone')
              : issueCount > 0
                ? t('images:gallery.issues', { count: issueCount })
                : t('images:gallery.images', { count });
          return (
            <li
              className={`group relative flex flex-col gap-2 ${picked.has(product.ean) ? 'rounded-2xl ring-2 ring-primary ring-offset-2 ring-offset-background' : ''}`}
              data-testid={`catalog-tile-${product.ean}`}
              key={product.ean}
            >
              <div className="relative aspect-square w-full overflow-hidden rounded-xl border bg-white">
                <Photo
                  alt={altText(t, (key) => i18n.exists(key), {
                    title: product.title,
                    role: product.images.primaryRole,
                    position: product.images.primaryPosition,
                  })}
                  url={product.images.primaryThumbUrl}
                />
                <span className="absolute top-0 left-0 z-10">
                  <SelectToggle
                    checked={picked.has(product.ean)}
                    disabled={running || atCap}
                    label={t('catalog:table.selectRow', { title: product.title })}
                    testId={`catalog-select-${product.ean}`}
                    title={
                      running
                        ? t('images:gallery.busy')
                        : atCap
                          ? t('catalog:selection.limit', { max: selectionMax })
                          : undefined
                    }
                    onToggle={() => onToggle(product.ean)}
                  />
                </span>
                {needsLook ? (
                  <span
                    className="absolute top-1.5 right-1.5 inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-1 text-xs font-medium text-warning"
                    data-testid="gallery-issue-badge"
                    title={imageText}
                  >
                    <TriangleAlert aria-hidden className="size-3" />
                    {t('images:gallery.issueBadge')}
                    <span className="sr-only">{imageText}</span>
                  </span>
                ) : null}
              </div>
              <div className="min-w-0 space-y-1">
                <Link
                  className="line-clamp-2 min-h-11 text-sm font-medium break-words after:absolute after:inset-0 after:rounded-xl hover:underline focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
                  data-testid={`catalog-open-${product.ean}`}
                  title={t('images:gallery.open', { title: product.title })}
                  to={`/review/${encodeURIComponent(product.ean)}?step=images`}
                >
                  {product.title}
                </Link>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <WorkflowBadge state={product.workflow?.state} />
                  <span className="text-xs text-muted-foreground tabular-nums" data-testid="gallery-image-count">
                    {formatNumber(count)}
                    <span className="sr-only"> {imageText}</span>
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
