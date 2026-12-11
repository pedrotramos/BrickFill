import { useSyncExternalStore } from 'react';
import type { ConflictInfo } from './api/client';
import { parseConflict } from './api/client';

/*
 * Drafts of what a person typed, kept until they are saved or the person chooses to drop them. A refused save
 * (409) never loses text: the draft gets the conflict attached, and only "take theirs" discards it. Drafts live in
 * sessionStorage (they survive a reload, and two tabs editing the same product never overwrite each other's text);
 * when storage is blocked or full they stay in memory for the page.
 */

export interface Draft<T = unknown> {
  key: string;
  value: T;
  /** The event the text was based on (`expectedEventId` of the save). */
  baseEventId: string | null;
  updatedAt: string;
  conflict: ConflictInfo | null;
}

export interface StorageLike {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

const PREFIX = 'brickfill.draft.';

/** `screen:object:field`; parts may not be empty or contain ":". */
export function draftKey(screen: string, id: string, field: string): string {
  for (const part of [screen, id, field]) {
    if (!part || part.includes(':')) throw new Error(`Invalid draft key part: ${JSON.stringify(part)}`);
  }
  return `${screen}:${id}:${field}`;
}

function readStored(key: string, raw: string | null): Draft | null {
  if (!raw) return null;
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('value' in body)) return null;
    const entry = body as Record<string, unknown>;
    return {
      key,
      value: entry.value,
      baseEventId: typeof entry.baseEventId === 'string' ? entry.baseEventId : null,
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
      conflict: entry.conflict && typeof entry.conflict === 'object' ? parseConflict(entry.conflict) : null,
    };
  } catch {
    return null;
  }
}

export function createDraftStore(storage: StorageLike | null, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());
  const memory = new Map<string, Draft | null>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const persist = (draft: Draft) => {
    try {
      storage?.setItem(
        PREFIX + draft.key,
        JSON.stringify({
          value: draft.value,
          baseEventId: draft.baseEventId,
          updatedAt: draft.updatedAt,
          conflict: draft.conflict,
        })
      );
    } catch {
      // full or blocked storage: the in-memory copy still holds the text for this page
    }
  };

  const get = (key: string): Draft | null => {
    if (memory.has(key)) return memory.get(key) ?? null;
    let raw: string | null = null;
    try {
      raw = storage?.getItem(PREFIX + key) ?? null;
    } catch {
      raw = null;
    }
    const draft = readStored(key, raw);
    memory.set(key, draft);
    return draft;
  };

  const put = (draft: Draft) => {
    memory.set(draft.key, draft);
    persist(draft);
    notify();
    return draft;
  };

  const discard = (key: string) => {
    const had = get(key) !== null;
    memory.set(key, null);
    try {
      storage?.removeItem(PREFIX + key);
    } catch {
      // nothing to do
    }
    if (had) notify();
  };

  return {
    get,
    save<T>(key: string, value: T, baseEventId: string | null): Draft<T> {
      JSON.stringify(value); // throws for values that cannot be kept (circular, BigInt)
      const previous = get(key);
      return put({
        key,
        value,
        baseEventId,
        updatedAt: now().toISOString(),
        conflict: previous?.conflict ?? null,
      }) as Draft<T>;
    },
    /** Attaches a refused save's conflict to the draft; the text stays. */
    markConflict(key: string, conflict: ConflictInfo): Draft | null {
      const draft = get(key);
      return draft ? put({ ...draft, conflict }) : null;
    },
    /** Keep my text: rebase it on the latest event so the retry is not refused again. */
    keepMine(key: string): Draft | null {
      const draft = get(key);
      if (!draft) return null;
      return put({ ...draft, baseEventId: draft.conflict?.latestEventId ?? draft.baseEventId, conflict: null });
    },
    /** Take theirs: the one path that drops the text. */
    takeTheirs(key: string) {
      discard(key);
    },
    /** After a successful save. */
    discard,
    list(prefix = ''): Draft[] {
      const keys = new Set([...memory.keys()]);
      try {
        const count = storage?.length ?? 0;
        for (let index = 0; index < count; index += 1) {
          const name = storage?.key?.(index);
          if (name?.startsWith(PREFIX)) keys.add(name.slice(PREFIX.length));
        }
      } catch {
        // storage not enumerable: memory only
      }
      return [...keys]
        .filter((key) => key.startsWith(prefix))
        .map(get)
        .filter((draft): draft is Draft => draft !== null);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;

function sessionStore(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The app's draft store. */
export const drafts = createDraftStore(sessionStore());

/** The draft under `key`, re-rendering when it changes. */
export function useDraft<T = unknown>(key: string): Draft<T> | null {
  return useSyncExternalStore(
    drafts.subscribe,
    () => drafts.get(key) as Draft<T> | null,
    () => null
  );
}
