import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ApiError, errorText } from '../../lib/api-errors';
import { api, type ConflictInfo } from '../../lib/api/client';
import { startGalleryPoll } from '../../lib/gallery-poll';
import { sameOrder } from '../../lib/image-order';
import {
  classifySaveFailure,
  galleryStatus,
  loadGallery,
  rejectImage,
  restoreImage,
  setRequestBody,
  setRights,
  shelves,
  uploadImage,
  type Gallery,
  type RejectDraft,
  type RightsState,
  saveSet,
} from '../../lib/images';

const MeSchema = z.object({ capabilities: z.array(z.string()).catch([]) });

/** May this person change images (`review.act`)? Unknown until `/api/me` answers: nothing is hidden, the server decides. */
export function useCanAct(): boolean {
  const [held, setHeld] = useState<string[] | null>(null);
  useEffect(() => {
    let active = true;
    api
      .request('/api/me', MeSchema, { fallbackKey: 'errors:ME_LOAD_FAILED' })
      .then((me) => active && setHeld(me.capabilities))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return held === null || held.includes('review.act');
}

const selectedIds = (gallery: Gallery) => shelves(gallery.images).selected.map((image) => image.id);

/**
 * The gallery of one product, and the person's draft of its order. Edits show at once and are saved in order, one
 * request at a time (the next one waits, so the server never sees two saves race from this page). A 409 stops saving and
 * keeps the order as a draft until the person chooses; any other failure keeps it too and offers to try again. The
 * server's answer after reject, restore, rights and uploads replaces the draft: those are decisions of their own.
 */
export function useGallery(ean: string) {
  const [gallery, setGallery] = useState<Gallery | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [order, setOrderState] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [draftBlocked, setDraftBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const serverRef = useRef<Gallery | null>(null);
  const orderRef = useRef<string[]>([]);
  const blockedRef = useRef(false);
  const flushingRef = useRef<Promise<void> | null>(null);
  const conflictRef = useRef<ConflictInfo | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const setOrder = useCallback((next: string[]) => {
    orderRef.current = next;
    setOrderState(next);
  }, []);

  /** Takes what the server says; the draft order is replaced unless the person has an unsaved one and `keepDraft` is set. */
  const adopt = useCallback(
    (next: Gallery, keepDraft = false) => {
      if (!aliveRef.current) return;
      serverRef.current = next;
      setGallery(next);
      if (!keepDraft) setOrder(selectedIds(next));
    },
    [setOrder]
  );

  const dirty = () => serverRef.current !== null && !sameOrder(orderRef.current, selectedIds(serverRef.current));

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await loadGallery(ean, signal);
        setLoadError(null);
        adopt(next);
      } catch (error) {
        if (signal?.aborted) return;
        setLoadError(errorText(error, 'images:error.load'));
      }
    },
    [adopt, ean]
  );

  useEffect(() => {
    const controller = new AbortController();
    serverRef.current = null;
    blockedRef.current = false;
    setGallery(null);
    setConflict(null);
    setDraftBlocked(false);
    setSaveError(null);
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /** Saves the draft order (and confirms when asked), one request at a time, until the server has what is on screen. */
  const flush = useCallback(
    async (options: { confirm?: boolean; expectedEventId?: string | null } = {}) => {
      let expected = options.expectedEventId;
      let confirm = options.confirm === true;
      for (;;) {
        const server = serverRef.current;
        if (!server || !aliveRef.current) return;
        const target = orderRef.current;
        const before = selectedIds(server);
        if (!confirm && sameOrder(target, before)) return;
        setSaving(true);
        setSaveError(null);
        try {
          const next = await saveSet(
            ean,
            setRequestBody(target, before, {
              confirm,
              expectedEventId: expected === undefined ? server.set.lastEventId : expected,
            })
          );
          confirm = false;
          expected = undefined;
          const unchanged = sameOrder(orderRef.current, target);
          adopt(next, !unchanged);
          if (unchanged) break;
        } catch (error) {
          const failure = classifySaveFailure(error);
          if (failure.kind === 'conflict') {
            blockedRef.current = true;
            conflictRef.current = failure.conflict;
            if (aliveRef.current) {
              setDraftBlocked(true);
              setConflict(failure.conflict);
            }
          } else if (aliveRef.current) {
            setSaveError(failure.message);
          }
          break;
        }
      }
      if (aliveRef.current) setSaving(false);
    },
    [adopt, ean]
  );

  const schedule = useCallback(() => {
    if (blockedRef.current || flushingRef.current) return;
    const run = flush().finally(() => {
      flushingRef.current = null;
    });
    flushingRef.current = run;
  }, [flush]);

  /** Shows a new order at once and saves it. */
  const commit = useCallback(
    (next: string[]) => {
      setOrder(next);
      schedule();
    },
    [schedule, setOrder]
  );

  /** One request after the saves in flight; the confirmation is the one place a person waits for the answer. */
  const confirm = useCallback(async () => {
    if (flushingRef.current) await flushingRef.current;
    if (blockedRef.current) return;
    await flush({ confirm: true });
  }, [flush]);

  const retrySave = useCallback(() => {
    setSaveError(null);
    schedule();
  }, [schedule]);

  /**
   * "Keep mine": the person's order is saved over what changed, against the gallery's newest event. The 409 body names
   * the same event now (it once named an older one: the server sorted ids as text), but reading the gallery again is
   * the safety net: it is exactly the value the save compares.
   */
  const keepMine = useCallback(async () => {
    blockedRef.current = false;
    setConflict(null);
    setDraftBlocked(false);
    try {
      adopt(await loadGallery(ean), true);
    } catch (error) {
      setSaveError(errorText(error, 'images:error.load'));
      return;
    }
    await flush();
  }, [adopt, ean, flush]);

  const takeTheirs = useCallback(() => {
    blockedRef.current = false;
    setConflict(null);
    setDraftBlocked(false);
    void load();
  }, [load]);

  const dismissConflict = useCallback(() => setConflict(null), []);
  const reviewConflict = useCallback(() => setConflict(conflictRef.current), []);

  /** A decision of its own (reject, restore, rights): waits for the saves, then the answer replaces the draft. */
  const mutate = useCallback(
    async (work: () => Promise<Gallery>) => {
      setBusy(true);
      setActionError(null);
      try {
        if (flushingRef.current) await flushingRef.current;
        adopt(await work());
        return true;
      } catch (error) {
        const failure = classifySaveFailure(error);
        if (failure.kind === 'conflict') {
          blockedRef.current = true;
          conflictRef.current = failure.conflict;
          setDraftBlocked(true);
          setConflict(failure.conflict);
        } else if (aliveRef.current) {
          setActionError(failure.message);
        }
        return false;
      } finally {
        if (aliveRef.current) setBusy(false);
      }
    },
    [adopt]
  );

  const reject = useCallback(
    (id: string, draft: RejectDraft) => mutate(() => rejectImage(ean, id, draft)),
    [ean, mutate]
  );
  const restore = useCallback(
    (id: string, reason: string) => mutate(() => restoreImage(ean, id, reason)),
    [ean, mutate]
  );
  const rights = useCallback(
    (id: string, state: RightsState) => mutate(() => setRights(ean, id, state)),
    [ean, mutate]
  );

  /** Sends the pictures one by one; each shows up processing, then ready. Returns what could not be sent. */
  const upload = useCallback(
    async (files: File[]) => {
      const failed: { name: string; message: string }[] = [];
      for (const file of files) {
        try {
          await uploadImage(ean, file);
        } catch (error) {
          failed.push({
            name: file.name,
            message: error instanceof ApiError ? error.message : errorText(error, 'images:error.upload'),
          });
        }
      }
      await load();
      return failed;
    },
    [ean, load]
  );

  // while the images job scores or normalizes, ask again; stop as soon as nothing is processing (or the screen leaves)
  const processing = gallery !== null && galleryStatus(gallery) === 'processing';
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!processing) {
      setSlow(false);
      return;
    }
    return startGalleryPoll({
      load: () => loadGallery(ean),
      onGallery: (next) => adopt(next, dirty()),
      onStop: (reason) => aliveRef.current && setSlow(reason !== 'ready'),
      paused: () => flushingRef.current !== null || blockedRef.current,
    });
  }, [adopt, ean, processing]);

  return {
    gallery,
    loadError,
    order,
    saving,
    saveError,
    conflict,
    draftBlocked,
    busy,
    actionError,
    commit,
    confirm,
    retrySave,
    keepMine,
    takeTheirs,
    dismissConflict,
    reviewConflict,
    reject,
    restore,
    rights,
    upload,
    slow,
    reload: load,
  };
}
