import { useState } from 'react';
import { ImageOff, RefreshCw } from 'lucide-react';
import { useTranslation } from '../../i18n/react';

/**
 * One picture of an image, in a frame whose size never changes (no layout shift): width and height are set, the
 * candidates load lazily and the cover eagerly. When it does not load, the frame says so; `retry` adds a button.
 */
export function ImagePicture({
  src,
  size,
  eager = false,
  retry = false,
  alt = '',
  className = '',
  fit = 'contain',
}: {
  src: string;
  /** The edge of the square the server renders this variant at, as a hint for the browser. */
  size: number;
  eager?: boolean;
  retry?: boolean;
  /** What the picture shows. Empty only where the same words are written next to it (the page names it already). */
  alt?: string;
  className?: string;
  fit?: 'contain' | 'cover';
}) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        className={`flex size-full flex-col items-center justify-center gap-1 bg-muted p-2 text-center text-xs text-muted-foreground ${className}`}
        data-testid="image-failed"
      >
        <ImageOff aria-hidden className="size-5" />
        {t('images:tile.failed')}
        {retry ? (
          <button
            className={`mt-1 inline-flex items-center gap-1 rounded-md border bg-background px-3 py-1.5 text-foreground`}
            data-testid="image-retry"
            type="button"
            onClick={() => {
              setFailed(false);
              setAttempt((current) => current + 1);
            }}
          >
            <RefreshCw aria-hidden className="size-3.5" />
            {t('images:tile.retry')}
          </button>
        ) : null}
      </span>
    );
  }
  return (
    <img
      alt={alt}
      className={`size-full bg-white ${fit === 'cover' ? 'object-cover' : 'object-contain'} ${className}`}
      decoding="async"
      draggable={false}
      fetchPriority={eager ? 'high' : 'auto'}
      height={size}
      loading={eager ? 'eager' : 'lazy'}
      src={attempt ? `${src}?retry=${attempt}` : src}
      width={size}
      onError={() => setFailed(true)}
    />
  );
}
