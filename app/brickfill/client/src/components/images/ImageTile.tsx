import type { DragEvent, KeyboardEvent, Ref } from 'react';
import { Loader2, Star, TriangleAlert, Upload } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { variantUrl, type GalleryImage } from '../../lib/images';
import { QualityBadge } from '../QualityBadge';
import { ImagePicture } from './ImagePicture';
import { verdictText } from './verdict-label';

/**
 * One image as a listbox option: a square frame (so nothing shifts while it loads), its position, a star when it is the
 * cover, and exactly one quality badge. The whole tile is the target; what you can do with it lives in the actions row
 * and in the keys, so no interactive control is nested inside the option.
 */
export function ImageTile({
  ean,
  image,
  position,
  total,
  active,
  tabbable,
  lifted,
  dropBefore,
  draggable,
  onActivate,
  onKeyDown,
  onDragStart,
  onDragEnd,
  tileRef,
  orderIndex,
  size = 'md',
}: {
  ean: string;
  image: GalleryImage;
  /** 1-based place in the publishing order, or null for a candidate. */
  position: number | null;
  total: number;
  active: boolean;
  tabbable: boolean;
  lifted: boolean;
  dropBefore: boolean;
  draggable: boolean;
  onActivate: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  tileRef: Ref<HTMLDivElement>;
  /** 0-based index in the publishing order (the drop target reads it). */
  orderIndex?: number;
  size?: 'md' | 'sm';
}) {
  const { t, i18n } = useTranslation();
  const cover = position === 1;
  const { tone, label } = verdictText(image, t, (key) => i18n.exists(key));
  const waiting = image.status === 'PROCESSING';
  const broken = image.status === 'FAILED';
  const name =
    position === null
      ? t('images:tile.labelCandidate', { index: image.id.slice(0, 4) })
      : t('images:tile.label', { position });
  // the name of the option is its own content (what is written on it, then this): WCAG 2.5.3, label in name
  const description = [
    name,
    position !== null ? t('images:order.position', { position, total }) : null,
    cover ? t('images:cover.tag') : null,
    image.origin === 'UPLOADED' ? t('images:tile.uploaded') : null,
    lifted ? t('images:tile.lifted') : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div
      aria-selected={active}
      className={`group/tile relative aspect-square shrink-0 snap-start overflow-hidden rounded-xl border bg-white outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
        size === 'sm' ? 'w-24' : 'w-32 sm:w-36'
      } ${active ? 'border-primary ring-2 ring-primary/40' : 'border-border hover:border-foreground/30'} ${
        lifted ? 'z-10 scale-[1.04] shadow-lg ring-2 ring-primary' : ''
      } ${dropBefore ? 'before:absolute before:inset-y-1 before:left-0 before:z-20 before:w-1 before:rounded-full before:bg-primary' : ''}`}
      data-order-index={orderIndex}
      data-lifted={lifted ? 'true' : undefined}
      data-testid={`image-tile-${image.id}`}
      draggable={draggable && image.ready}
      ref={tileRef}
      role="option"
      tabIndex={tabbable ? 0 : -1}
      onClick={onActivate}
      onDragEnd={onDragEnd}
      onDragStart={onDragStart}
      onFocus={onActivate}
      onKeyDown={onKeyDown}
    >
      {waiting ? (
        <span className="flex size-full flex-col items-center justify-center gap-1 bg-muted text-xs text-muted-foreground">
          <Loader2 aria-hidden className="size-5 animate-spin motion-reduce:animate-none" />
          {t('images:tile.processing')}
        </span>
      ) : broken ? (
        <span className="flex size-full flex-col items-center justify-center gap-1 bg-muted p-2 text-center text-xs text-muted-foreground">
          <TriangleAlert aria-hidden className="size-5" />
          {t('images:tile.failedUpload')}
        </span>
      ) : (
        <ImagePicture eager={cover} size={size === 'sm' ? 160 : 256} src={variantUrl(ean, image.id, 'thumb')} />
      )}
      {position !== null ? (
        <span
          className="absolute top-1.5 left-1.5 inline-flex h-6 min-w-6 items-center justify-center gap-0.5 rounded-full bg-foreground/85 px-1.5 text-xs font-semibold text-background tabular-nums"
          data-testid="tile-position"
        >
          {cover ? <Star aria-hidden className="size-3 fill-current" /> : null}
          {position}
        </span>
      ) : null}
      {image.origin === 'UPLOADED' ? (
        <span
          className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-full bg-background/90 text-foreground shadow-sm"
          title={t('images:tile.uploaded')}
        >
          <Upload aria-hidden className="size-3" />
        </span>
      ) : null}
      <span className="sr-only">{description}</span>
      {!waiting && !broken ? (
        <span
          className="absolute inset-x-1.5 bottom-1.5 flex [&>*]:max-w-full [&>*]:overflow-hidden [&_[data-testid=quality-badge]]:gap-1 [&_[data-testid=quality-badge]]:px-1.5 [&_[data-testid=quality-badge]]:text-[11px] [&_[data-testid=quality-badge]]:whitespace-normal"
          data-testid="tile-verdict"
          title={label}
        >
          <QualityBadge verdict={tone}>
            <span className="[overflow-wrap:anywhere]">{label}</span>
          </QualityBadge>
        </span>
      ) : null}
    </div>
  );
}
