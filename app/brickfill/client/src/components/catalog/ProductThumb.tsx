import { useState } from 'react';
import { Package } from 'lucide-react';

/**
 * The product's photo as a small square tile. Fixed size (no layout shift), lazy, and a neutral tile with an icon when
 * there is no photo or it does not load. The image URL is the opaque same-origin one the server gave (`catalog-query`
 * keeps only `/api/` paths); the client never builds a Volume path.
 */
export function ProductThumb({ url, size = 40 }: { url: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size };
  if (!url || failed) {
    return (
      <span
        className="grid shrink-0 place-items-center rounded-md border bg-muted text-muted-foreground"
        data-testid="product-thumb-placeholder"
        aria-hidden="true"
        style={style}
      >
        <Package aria-hidden className="h-1/2 w-1/2" strokeWidth={1.5} />
      </span>
    );
  }
  return (
    <img
      alt=""
      className="shrink-0 rounded-md border bg-muted object-cover"
      data-testid="product-thumb"
      decoding="async"
      height={size}
      loading="lazy"
      src={url}
      style={style}
      width={size}
      onError={() => setFailed(true)}
    />
  );
}
