import { RefreshCw, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import type { GalleryImage } from '../../lib/images';
import { safeUrl } from '../../lib/safe-url';
import { TOUCH } from './touch';

const LINK = `${TOUCH} inline-flex min-h-9 items-center rounded-md border px-3 text-sm hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`;

/**
 * Pictures BrickFill could not process. They cannot be picked or ordered, so they are not options of the two lists (a
 * button inside an option is not allowed); each is a card with what to do: read the images again, or open the source.
 */
export function FailedImages({ images, onRetry }: { images: readonly GalleryImage[]; onRetry: () => void }) {
  const { t } = useTranslation();
  if (images.length === 0) return null;
  return (
    <section aria-labelledby="images-failed-title" className="space-y-2" data-testid="images-failed">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold" id="images-failed-title">
          {t('images:failed.title')} <span className="text-muted-foreground tabular-nums">{images.length}</span>
        </h3>
        <p className="text-xs text-muted-foreground">{t('images:failed.hint')}</p>
      </div>
      <ul className="flex flex-wrap gap-2">
        {images.map((image) => {
          const source = safeUrl(image.source.pageUrl) ?? safeUrl(image.source.url);
          return (
            <li
              className="flex w-44 flex-col gap-2 rounded-xl border bg-muted/40 p-3 text-xs text-muted-foreground"
              data-testid={`image-tile-${image.id}`}
              key={image.id}
            >
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
                {t('images:tile.failedUpload')}
              </span>
              {image.source.host ? <span className="break-all">{image.source.host}</span> : null}
              <div className="flex flex-wrap gap-2">
                <button
                  className="inline-flex min-h-9 items-center gap-1 rounded-md border bg-background px-3 text-sm text-foreground"
                  data-testid="image-retry"
                  type="button"
                  onClick={onRetry}
                >
                  <RefreshCw aria-hidden className="size-3.5" />
                  {t('images:tile.retry')}
                </button>
                {source ? (
                  <a
                    className={LINK}
                    data-testid="image-source-link"
                    href={source}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {t('images:tile.source')}
                  </a>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
