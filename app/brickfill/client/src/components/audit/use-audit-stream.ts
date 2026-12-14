import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorText } from '../../lib/api-errors';
import { loadAuditPage, type AuditEvent, type AuditView } from '../../lib/audit';

export interface AuditStream {
  events: AuditEvent[];
  nextCursor: string | null;
  /** The first page of this view. */
  status: 'loading' | 'ready' | 'error';
  error: { message: string; code: string | null } | null;
  /** The next page, while it loads or when it failed (the events already shown stay). */
  more: 'idle' | 'loading' | 'error';
  loadMore: () => void;
}

interface Loaded {
  /** The view and refresh the answer belongs to: an answer for another key is not shown. */
  key: string;
  events: AuditEvent[];
  nextCursor: string | null;
  error: AuditStream['error'];
  more: AuditStream['more'];
}

/**
 * The events of a view, a page at a time by cursor. A new view (or `refreshToken`) starts again from the first page and
 * drops any page still on its way, so a slow answer for an old filter never lands in a new list.
 */
export function useAuditStream(view: AuditView, refreshToken: number): AuditStream {
  const filters = JSON.stringify(view);
  const key = `${filters}|${refreshToken}`;
  const [state, setState] = useState<Loaded | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadAuditPage(JSON.parse(filters) as AuditView, null, controller.signal)
      .then((page) => setState({ key, events: page.events, nextCursor: page.nextCursor, error: null, more: 'idle' }))
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          key,
          events: [],
          nextCursor: null,
          error: {
            message: errorText(caught, 'errors:AUDIT_LOAD_FAILED'),
            code: caught instanceof ApiError ? caught.code : null,
          },
          more: 'idle',
        });
      });
    return () => controller.abort();
    // `key` stands for the view and the token
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const current = state?.key === key ? state : null;
  const cursor = current?.nextCursor ?? null;
  const busy = current?.more === 'loading';
  const loadMore = useCallback(() => {
    if (!cursor || busy) return;
    setState((now) => (now?.key === key ? { ...now, more: 'loading' } : now));
    loadAuditPage(JSON.parse(filters) as AuditView, cursor, undefined)
      .then((page) =>
        setState((now) => {
          if (now?.key !== key) return now;
          const seen = new Set(now.events.map((event) => event.id));
          return {
            ...now,
            events: [...now.events, ...page.events.filter((event) => !seen.has(event.id))],
            nextCursor: page.nextCursor,
            more: 'idle',
          };
        })
      )
      .catch(() => setState((now) => (now?.key === key ? { ...now, more: 'error' } : now)));
    // `key` stands for the view and the token
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, busy, key]);

  return {
    events: current?.events ?? [],
    nextCursor: cursor,
    status: !current ? 'loading' : current.error ? 'error' : 'ready',
    error: current?.error ?? null,
    more: current?.more ?? 'idle',
    loadMore,
  };
}
