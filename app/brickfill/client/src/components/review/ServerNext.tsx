import { useEffect } from 'react';
import { useCatalogQuery } from '../../lib/catalog-query';

/**
 * The server's own "next in queue" for a product opened from outside the session's queue (a catalog link). Mounted
 * only then, so a product that is in the queue does not pay for a read it never uses. Draws nothing.
 */
export function ServerNext({
  ean,
  refreshToken,
  onNext,
}: {
  ean: string;
  refreshToken: number;
  onNext: (next: { ean: string; title: string } | null) => void;
}) {
  const query = useCatalogQuery('next_in_queue', { ean, refresh_token: String(refreshToken) }, { keepPrevious: true });
  const row = query.data?.[0] ?? null;
  const nextEan = row?.ean ?? null;
  const title = row?.display_title || row?.ean || '';
  useEffect(() => {
    onNext(nextEan ? { ean: nextEan, title } : null);
  }, [nextEan, title, onNext]);
  return null;
}
