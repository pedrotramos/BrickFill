import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useTranslation } from '../../i18n/react';
import { ApiError, errorText, queryErrorText } from '../../lib/api-errors';
import { api, ConflictError, type ConflictInfo } from '../../lib/api/client';
import { loadMe } from '../../lib/capabilities';
import { useCatalogQuery } from '../../lib/catalog-query';
import {
  blockerViews,
  classifyDecisionFailure,
  clearReasonProblem,
  decisionRequest,
  loadPublishedDiff,
  loadReviewBundle,
  recallRejectReason,
  rejectProblem,
  rememberRejectReason,
  saveAttributeCheck,
  submitDecision,
  undoStatus,
  type DecisionIntent,
  type PublishedDiff,
  type RejectDraft,
  type ReviewBundle,
} from '../../lib/decision';
import { draftKey, drafts } from '../../lib/draft-store';
import { dedupedRead } from '../../lib/shared-reads';
import {
  type ManualEvidence,
  type ManualEvidenceDraft,
  addManualEvidence,
  evidencePayload,
  removeManualEvidence,
} from '../../lib/manual-evidence';
import {
  PREFETCH_DELAY_MILLISECONDS,
  adjacent,
  isDecidedState,
  noteRateLimited,
  prefetchAllowed,
  rateLimitedUntil,
  resolveNextOpen,
  createQueueContext,
  loadProductRow,
  loadQueueContext,
  loadReviewQueue,
  markDone,
  markOpen,
  nextTarget,
  prefetchTarget,
  progressOf,
  saveQueueContext,
  sessionQueueStorage,
  skipProduct,
  type ProductRow,
  type QueueContext,
} from '../../lib/review-queue';
import type { AttributeOverride, GeneratedPayload } from './attribute-views';
import { buildAttributeViews, issuesByAttribute, parseJson } from './attribute-views';
import { toReviewRow } from './attribute-groups';
import type { DecisionResult } from './DecisionBar';
import { useMediaQuery } from './use-media-query';
import { useRecapture } from './use-recapture';

/* ---- what the server knows about the edits and the reviewer's own evidence ---- */

const ReviewStateSchema = z.object({
  overrides: z.array(z.unknown()).catch([]),
  evidence: z.array(z.unknown()).catch([]),
});

function loadReviewState(ean: string) {
  const url = `/api/products/${encodeURIComponent(ean)}/review-state`;
  return dedupedRead(url, () => api.request(url, ReviewStateSchema, { fallbackKey: 'errors:REVIEW_LOAD_FAILED' }));
}

/** What this person may do, to say so on a disabled button; the server decides (it refuses with 403 anyway). */
function useCapabilities(): { decide: boolean; act: boolean } {
  const [held, setHeld] = useState<string[] | null>(null);
  useEffect(() => {
    let active = true;
    capabilitiesOnce()
      .then((capabilities) => active && setHeld(capabilities))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  // until it is known (or when /api/me is unavailable) nothing is hidden: the server is the one that refuses
  return { decide: held === null || held.includes('review.decide'), act: held === null || held.includes('review.act') };
}

/** Roles change rarely: one read serves every product of the session (each product load is already a dozen reads). */
function capabilitiesOnce(): Promise<string[]> {
  // the one read of /api/me of the session (lib/capabilities), shared with the Enrich action of this page
  return loadMe().then((me) => me.capabilities);
}

/* ---- read ahead: the next product's bundle is asked for after a second on this one ---- */

const PREFETCH_TTL_MILLISECONDS = 15_000;
const prefetched = new Map<string, { at: number; takenAt: number | null; bundle: Promise<ReviewBundle> }>();
/** A read-ahead that was just used answers once more for this long: a double effect (development) must not read twice. */
const TAKEN_GRACE_MILLISECONDS = 2_000;

function prefetchProduct(ean: string) {
  const entry = prefetched.get(ean);
  if (entry && Date.now() - entry.at < PREFETCH_TTL_MILLISECONDS) return;
  const bundle = loadReviewBundle(ean);
  bundle.catch(() => prefetched.delete(ean));
  prefetched.set(ean, { at: Date.now(), takenAt: null, bundle });
}

function takePrefetched(ean: string): Promise<ReviewBundle> | null {
  const entry = prefetched.get(ean);
  if (!entry) return null;
  const now = Date.now();
  if (
    now - entry.at >= PREFETCH_TTL_MILLISECONDS ||
    (entry.takenAt !== null && now - entry.takenAt >= TAKEN_GRACE_MILLISECONDS)
  ) {
    prefetched.delete(ean);
    return null;
  }
  entry.takenAt ??= now;
  return entry.bundle;
}

/* ---- the hook ---- */

export type Pending = 'accept' | 'clear' | 'approve' | 'reject' | 'undo' | null;

export interface PendingConflict {
  info: ConflictInfo;
  /** The draft that holds what the person typed; only "take theirs" drops it. */
  draftKey: string | null;
  scope: 'decision' | 'check' | 'edit';
}

const EMPTY_REJECT: RejectDraft = { reason: null, note: '', suggestRule: false };

/** Everything the workstation shows and does for one product. */
export function useWorkstation(ean: string) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const capabilities = useCapabilities();

  const [refreshToken, setRefreshToken] = useState(() => Date.now());
  const parameters = useMemo(() => ({ ean, refresh_token: String(refreshToken) }), [ean, refreshToken]);
  const detail = useCatalogQuery('product_detail', parameters, { keepPrevious: true });
  const attributes = useCatalogQuery('product_attributes', parameters, { keepPrevious: true });
  const facts = useCatalogQuery('product_facts', parameters, { keepPrevious: true });
  const issues = useCatalogQuery('product_issues', parameters, { keepPrevious: true });

  // the server's own next product, read by <ServerNext> only for a product outside the session's queue (a catalog link)
  const [serverNext, setServerNext] = useState<{ ean: string; title: string } | null>(null);
  const coarsePointer = useMediaQuery('(pointer: coarse)');

  const [bundle, setBundle] = useState<ReviewBundle | null>(null);
  const [overrides, setOverrides] = useState<AttributeOverride[]>([]);
  const [evidence, setEvidence] = useState<ManualEvidence[]>([]);
  const [row, setRow] = useState<ProductRow | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The latest audit event this page knows: every save is based on it, and a newer one on the server refuses it. */
  const eventRef = useRef<string | null>(null);
  const settling = useRef<Promise<unknown>>(Promise.resolve());
  const busyRef = useRef(false);

  const recapture = useRecapture(ean, searchParams.get('evidence_run') ?? '', refreshToken);

  /** The decision part: the bundle (blockers, checks, last event) and the catalog row (state, flags). */
  const refreshReview = useCallback(async () => {
    const work = (async () => {
      const [next, nextRow] = await Promise.all([
        loadReviewBundle(ean),
        loadProductRow(ean, { fresh: true }).catch(() => null),
      ]);
      eventRef.current = next.lastEventId;
      setBundle(next);
      if (nextRow) setRow(nextRow);
    })();
    settling.current = work.catch(() => undefined);
    return work;
  }, [ean]);

  /** First load and full reloads: also the edits and the evidence of the reviewer. */
  const reload = useCallback(async () => {
    try {
      const first = takePrefetched(ean);
      const [next, state, nextRow] = await Promise.all([
        first ?? loadReviewBundle(ean),
        loadReviewState(ean),
        loadProductRow(ean).catch(() => null),
      ]);
      eventRef.current = next.lastEventId;
      setBundle(next);
      setOverrides(state.overrides as AttributeOverride[]);
      setEvidence(state.evidence as ManualEvidence[]);
      if (nextRow) setRow(nextRow);
      setLoadError(null);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'RATE_LIMITED') noteRateLimited();
      setLoadError(errorText(error, 'errors:REVIEW_LOAD_FAILED'));
    } finally {
      setLoaded(true);
    }
  }, [ean]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const refresh = () => {
    setRefreshToken(Date.now());
    void reload();
  };

  /* ---- the queue ---- */

  const [queue, setQueueState] = useState<QueueContext | null>(() => loadQueueContext(sessionQueueStorage()));
  const setQueue = useCallback((next: QueueContext) => {
    setQueueState(next);
    saveQueueContext(sessionQueueStorage(), next);
  }, []);
  const queueSort = searchParams.get('queue') === 'title' ? 'title' : 'impact';
  const [queueAttempt, setQueueAttempt] = useState(0);
  useEffect(() => {
    if (queue) return;
    let active = true;
    let retry: number | undefined;
    loadReviewQueue(queueSort)
      .then(({ items, sort }) => active && setQueue(createQueueContext(items, { sort })))
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'RATE_LIMITED') noteRateLimited();
        // a busy server (429) or a dropped connection: ask again a few times, 1 s, 2 s, 4 s apart
        if (active && queueAttempt < 3) {
          retry = window.setTimeout(() => setQueueAttempt((count) => count + 1), 1000 * 2 ** queueAttempt);
        }
      });
    return () => {
      active = false;
      window.clearTimeout(retry);
    };
    // the queue is read once per session; skipping and deciding keep it afterwards
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueAttempt]);

  const progress = queue ? progressOf(queue, ean) : null;
  const neighbours = queue ? adjacent(queue, ean) : { previous: null, next: null };
  const outsideQueue = queue !== null && progress === null;
  const nextProduct = outsideQueue ? (serverNext?.ean ?? null) : neighbours.next;

  // the next product is read ahead after a second on this one (Doherty)
  useEffect(() => {
    const target = progress === null ? (serverNext?.ean ?? null) : queue ? prefetchTarget(queue, ean) : null;
    if (!target) return;
    const timer = window.setTimeout(() => {
      // one product ahead, and only when it costs nothing that matters: not on a touch screen, not while limited
      if (prefetchAllowed({ coarsePointer, limitedUntil: rateLimitedUntil(), now: Date.now() }))
        prefetchProduct(target);
    }, PREFETCH_DELAY_MILLISECONDS);
    return () => window.clearTimeout(timer);
  }, [queue, ean, progress, serverNext, coarsePointer]);

  const goTo = useCallback(
    (target: string | null) => {
      if (target) void navigate(`/review/${encodeURIComponent(target)}`);
    },
    [navigate]
  );

  /**
   * Next ([ ] and the button): the next product that still needs a person. The queue is a snapshot and others review
   * too, so a product decided meanwhile is skipped silently (and marked done here); its state is one catalog row,
   * which the page it opens then reuses.
   */
  const goNext = useCallback(async () => {
    if (outsideQueue || !queue) return goTo(nextProduct);
    const { target, skipped } = await resolveNextOpen(queue, ean, async (candidate) => {
      return (await loadProductRow(candidate))?.workflow?.state;
    });
    if (skipped.length) setQueue(skipped.reduce(markDone, queue));
    goTo(target);
  }, [outsideQueue, queue, nextProduct, ean, goTo, setQueue]);

  /* ---- what is on screen ---- */

  const views = useMemo(
    () =>
      buildAttributeViews(
        {
          attributes: attributes.data ?? [],
          facts: facts.data ?? [],
          issues: issues.data ?? [],
          resultJson: detail.data?.[0]?.result_json,
          recapture: recapture.recapture,
          overrides,
          manualEvidence: evidence,
          bundle: bundle?.attributes ?? [],
        },
        t
      ),
    [attributes.data, facts.data, issues.data, detail.data, recapture.recapture, overrides, evidence, bundle, t]
  );
  const rows = useMemo(() => {
    const issuesByCode = issuesByAttribute(issues.data ?? []);
    const names = new Map(views.map((view) => [view.code, view.name]));
    return (bundle?.attributes ?? []).map((attribute) => {
      const row = toReviewRow(attribute, issuesByCode.get(attribute.code)?.length ?? 0);
      return names.has(attribute.code) && !attribute.name ? { ...row, name: names.get(attribute.code)! } : row;
    });
  }, [bundle, issues.data, views]);
  const blockers = useMemo(() => blockerViews(bundle?.blockers ?? []), [bundle]);

  const product = detail.data?.[0] ?? null;
  const generated = parseJson<GeneratedPayload>(product?.result_json, {});
  const queryError =
    queryErrorText(detail) || queryErrorText(attributes) || queryErrorText(facts) || queryErrorText(issues);

  /* ---- actions ---- */

  const [pending, setPending] = useState<Pending>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);
  const [result, setResult] = useState<DecisionResult | null>(null);
  const undoTo = useRef<'PENDING' | 'IN_REVIEW'>('PENDING');
  const [panelEpoch, setPanelEpoch] = useState(0);

  const rejectKey = draftKey('review', ean, 'reject');
  const [rejectDraft, setRejectDraftState] = useState<RejectDraft>(() => {
    const kept = drafts.get(rejectKey)?.value as Partial<RejectDraft> | undefined;
    return {
      reason: kept?.reason ?? recallRejectReason(sessionQueueStorage()),
      note: kept?.note ?? '',
      suggestRule: kept?.suggestRule ?? false,
    };
  });
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const setRejectDraft = (next: RejectDraft) => {
    setRejectDraftState(next);
    // what is typed survives a reload and a refused save; it is dropped only by a saved rejection or "take theirs"
    if (next.note || next.suggestRule) drafts.save(rejectKey, next, eventRef.current);
    else drafts.discard(rejectKey);
  };

  /** Runs one write at a time: a second press while one is saving does nothing (idempotent keys, no double saves). */
  const exclusive = async (kind: Exclude<Pending, null>, work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(kind);
    setActionError(null);
    try {
      await work();
    } finally {
      busyRef.current = false;
      setPending(null);
    }
  };

  /** A refused write: the dialog for someone else's save, the server's blockers beside Approve, else a line. */
  const failed = async (error: unknown, scope: PendingConflict['scope'], key: string | null) => {
    const failure = classifyDecisionFailure(error);
    if (failure.kind === 'conflict') {
      if (key) drafts.markConflict(key, failure.conflict);
      setConflict({ info: failure.conflict, draftKey: key, scope });
      await refreshReview().catch(() => undefined);
    } else if (failure.kind === 'blocked') {
      await refreshReview().catch(() => undefined);
      setActionError(t('errors:BLOCKED'));
    } else {
      setActionError(failure.message);
      await refreshReview().catch(() => undefined);
    }
    return failure;
  };

  const check = (code: string, state: 'ACCEPTED' | 'CLEARED', reason?: string, draftId?: string) =>
    exclusive(state === 'ACCEPTED' ? 'accept' : 'clear', async () => {
      const previous = bundle;
      // the row answers at once (Doherty); the server's answer replaces it
      setBundle((current) =>
        current
          ? {
              ...current,
              attributes: current.attributes.map((a) => (a.code === code ? { ...a, checkState: state } : a)),
            }
          : current
      );
      try {
        const eventId = await saveAttributeCheck(ean, code, state, {
          runId: bundle?.runId ?? null,
          expectedEventId: eventRef.current,
          reason,
        });
        if (eventId) eventRef.current = eventId;
        if (draftId) drafts.discard(draftId);
        setClearing(null);
        await refreshReview();
      } catch (error) {
        setBundle(previous);
        const failure = await failed(error, 'check', draftId ?? null);
        // a refusal about the reason itself is said in the popover, where it can be fixed
        if (failure.kind === 'error' && state === 'CLEARED') {
          setClearing((current) => (current ? { ...current, error: failure.message } : current));
          setActionError(null);
        }
      }
    });

  const accept = (code: string) => check(code, 'ACCEPTED');

  /* R: clearing a value says why. The popover keeps what was typed (and the draft store, across a refused save). */
  const [clearing, setClearing] = useState<{ code: string; text: string; error: string | null } | null>(null);
  const clearKey = (code: string) => draftKey('review', ean, `clear.${code}`);
  const startClear = (code: string) => {
    if (busyRef.current) return;
    const kept = drafts.get(clearKey(code))?.value as { text?: string } | undefined;
    setClearing({ code, text: kept?.text ?? '', error: null });
  };
  const setClearText = (text: string) => {
    setClearing((current) => (current ? { ...current, text, error: null } : current));
    if (clearing) {
      if (text.trim()) drafts.save(clearKey(clearing.code), { text }, eventRef.current);
      else drafts.discard(clearKey(clearing.code));
    }
  };
  const submitClear = () => {
    if (!clearing || clearReasonProblem(clearing.text)) return;
    return check(clearing.code, 'CLEARED', clearing.text, clearKey(clearing.code));
  };

  const saveOverride = async (
    code: string,
    name: string,
    value: string,
    reason: string,
    draft: ManualEvidenceDraft
  ): Promise<string | null> => {
    const key = draftKey('review', ean, `edit.${code}`);
    // only a conflict keeps the typed edit across a reload (below); any other refusal leaves it in the open editor
    try {
      // every human edit carries its own evidence: the screenshot is uploaded first, then the edit references it
      const proof = await evidencePayload(ean, code, draft);
      await api.request(`/api/products/${encodeURIComponent(ean)}/attribute-overrides`, z.unknown(), {
        method: 'POST',
        body: {
          attributeCode: code,
          attributeName: name,
          value,
          reason,
          evidence: proof,
          // the event this page showed: a newer one is somebody else's change, refused with a 409
          expectedEventId: eventRef.current,
        },
        fallbackKey: 'errors:OVERRIDE_SAVE_FAILED',
      });
      drafts.discard(key);
      await reload();
      return null;
    } catch (error) {
      if (error instanceof ConflictError) {
        drafts.save(key, { value, reason }, eventRef.current);
        drafts.markConflict(key, error.conflict);
        setConflict({ info: error.conflict, draftKey: key, scope: 'edit' });
      }
      return errorText(error, 'errors:OVERRIDE_SAVE_FAILED');
    }
  };

  /** What a refused or interrupted edit of this attribute left behind, for the editor to open with. */
  const keptEdit = (code: string): { value: string; reason: string } | null => {
    const kept = drafts.get(draftKey('review', ean, `edit.${code}`))?.value as
      | { value?: unknown; reason?: unknown }
      | undefined;
    return kept && typeof kept.value === 'string' && typeof kept.reason === 'string'
      ? { value: kept.value, reason: kept.reason }
      : null;
  };

  /** Closing the editor by hand abandons what a conflict kept of it: a reload must not bring it back. */
  const discardKeptEdit = (code: string) => drafts.discard(draftKey('review', ean, `edit.${code}`));

  const [removingOverride, setRemovingOverride] = useState<string | null>(null);
  const removeOverride = async (code: string): Promise<string | null> => {
    setRemovingOverride(code);
    try {
      await api.request(
        `/api/products/${encodeURIComponent(ean)}/attribute-overrides/${encodeURIComponent(code)}`,
        z.unknown(),
        { method: 'DELETE', fallbackKey: 'errors:OVERRIDE_RESTORE_FAILED' }
      );
      await reload();
      return null;
    } catch (error) {
      return errorText(error, 'errors:OVERRIDE_RESTORE_FAILED');
    } finally {
      setRemovingOverride(null);
    }
  };

  const addEvidence = async (code: string, name: string, draft: ManualEvidenceDraft): Promise<string | null> => {
    try {
      await addManualEvidence(ean, code, name, draft, bundle?.runId ?? null);
      await reload();
      return null;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REVIEW_STALE') {
        setRefreshToken(Date.now());
        await reload();
      }
      return errorText(error, 'errors:EVIDENCE_SAVE_FAILED');
    }
  };

  const removeEvidence = async (code: string, id: number): Promise<string | null> => {
    try {
      await removeManualEvidence(ean, code, id);
      await reload();
      return null;
    } catch (error) {
      return errorText(error, 'errors:EVIDENCE_REMOVE_FAILED');
    }
  };

  const decide = (intent: DecisionIntent) =>
    exclusive(intent.kind === 'undo' ? 'undo' : intent.kind === 'approve' ? 'approve' : 'reject', async () => {
      // an undo is based on the event the decision wrote: wait for the page to have read it
      if (intent.kind === 'undo') await settling.current;
      const before = bundle?.review ?? null;
      const key = intent.kind === 'reject' ? rejectKey : null;
      setRejectError(null);
      try {
        await submitDecision(
          ean,
          decisionRequest(intent, { runId: bundle?.runId ?? null, basedOnEventId: eventRef.current })
        );
      } catch (error) {
        const failure = await failed(error, 'decision', key);
        if (failure.kind === 'error' && intent.kind === 'reject') {
          setRejectError(failure.message);
          setActionError(null);
        }
        return;
      }
      if (intent.kind === 'undo') {
        setResult(null);
        if (queue) setQueue(markOpen(queue, ean));
        await refreshReview().catch(() => undefined);
        return;
      }
      undoTo.current = undoStatus(before?.status);
      if (intent.kind === 'reject') {
        rememberRejectReason(sessionQueueStorage(), intent.reason);
        drafts.discard(rejectKey);
        setRejectDraftState({ ...EMPTY_REJECT, reason: intent.reason });
        setRejectOpen(false);
      }
      const decided = queue ? markDone(queue, ean) : null;
      if (decided) setQueue(decided);
      const following = outsideQueue
        ? serverNext
        : decided && nextTarget(decided, ean)
          ? {
              ean: nextTarget(decided, ean)!,
              title: decided.titles[nextTarget(decided, ean)!] ?? nextTarget(decided, ean)!,
            }
          : null;
      setResult({
        kind: intent.kind,
        at: Date.now(),
        next: following,
        reviewed: decided ? decided.done.length : 1,
      });
      // read the new event and state in the background: the lock is free at once, and an Undo waits for it (settling)
      void refreshReview().catch(() => undefined);
      // the snapshot is old: make sure the product the row names still needs a person, else move on to the next one
      if (decided && !outsideQueue) {
        void resolveNextOpen(decided, ean, async (candidate) => (await loadProductRow(candidate))?.workflow?.state)
          .then(({ target, skipped }) => {
            const settled = skipped.reduce(markDone, decided);
            if (skipped.length) setQueue(settled);
            setResult((current) =>
              current && current.next?.ean !== target
                ? { ...current, next: target ? { ean: target, title: settled.titles[target] ?? target } : null }
                : current
            );
          })
          .catch(() => undefined);
      }
    });

  const approve = () => decide({ kind: 'approve' });
  const undo = () => decide({ kind: 'undo', status: undoTo.current });
  const reject = () => {
    if (rejectProblem(rejectDraft) || !rejectDraft.reason) return;
    return decide({
      kind: 'reject',
      reason: rejectDraft.reason,
      note: rejectDraft.note,
      suggestRule: rejectDraft.suggestRule,
    });
  };

  /** Skip: to the end of my queue, no state change; the product that takes its place opens. */
  const skip = () => {
    if (!queue) return;
    const index = queue.eans.indexOf(ean);
    const skipped = skipProduct(queue, ean);
    if (skipped === queue) return;
    setQueue(skipped);
    goTo(skipped.eans[index] ?? null);
  };

  const [compare, setCompare] = useState(false);
  const [diff, setDiff] = useState<PublishedDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  useEffect(() => {
    if (!compare) return;
    const controller = new AbortController();
    setDiffLoading(true);
    setDiffError(null);
    loadPublishedDiff(ean, controller.signal)
      .then(setDiff)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setDiffError(errorText(error, 'errors:REVIEW_LOAD_FAILED'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiffLoading(false);
      });
    return () => controller.abort();
  }, [compare, ean, bundle?.lastEventId]);

  /** The ConflictDialog's three answers. The draft is dropped only by the second. */
  const resolveConflict = {
    keepMine: () => {
      if (conflict?.draftKey) drafts.keepMine(conflict.draftKey);
      // the retry is based on the event the conflict reported, now: the refresh below may answer after it is sent
      if (conflict?.info.latestEventId) eventRef.current = conflict.info.latestEventId;
      if (conflict?.scope === 'decision' && conflict.draftKey) setRejectOpen(true);
      if (conflict?.scope === 'check' && conflict.draftKey) {
        const code = conflict.draftKey.split(':')[2]?.replace(/^clear\./, '');
        if (code) startClear(code);
      }
      setConflict(null);
      void refreshReview().catch(() => undefined);
    },
    takeTheirs: () => {
      if (conflict?.draftKey) drafts.takeTheirs(conflict.draftKey);
      if (conflict?.scope === 'decision') setRejectDraftState({ ...EMPTY_REJECT, reason: rejectDraft.reason });
      if (conflict?.scope === 'edit') setPanelEpoch((epoch) => epoch + 1);
      setConflict(null);
      void reload();
    },
    dismiss: () => setConflict(null),
  };

  return {
    ean,
    loaded,
    loadError,
    queryError,
    product,
    row,
    bundle,
    views,
    rows,
    blockers,
    generated,
    recapture,
    capabilities,
    refresh,
    refreshing: detail.loading || attributes.loading,
    /** The catalog queries have answered at least once. */
    attributesLoading: attributes.loading && !attributes.data,
    detailLoading: detail.loading && !detail.data,
    queue: { context: queue, progress, previous: neighbours.previous, next: nextProduct },
    outsideQueue,
    refreshToken,
    onServerNext: setServerNext,
    goTo,
    goNext,
    /** Someone else decided this product since the queue was taken: it is not edited from here. */
    decidedElsewhere:
      !result && progress !== null && isDecidedState(row?.workflow?.state) ? (row?.workflow?.state ?? null) : null,
    clearing: {
      state: clearing,
      start: startClear,
      setText: setClearText,
      submit: submitClear,
      cancel: () => setClearing(null),
    },
    skip,
    pending,
    actionError,
    conflict,
    resolveConflict,
    result,
    panelEpoch,
    accept,
    saveOverride,
    keptEdit,
    discardKeptEdit,
    removeOverride,
    removingOverride,
    addEvidence,
    removeEvidence,
    approve,
    undo,
    reject,
    rejecting: {
      open: rejectOpen,
      setOpen: setRejectOpen,
      draft: rejectDraft,
      setDraft: setRejectDraft,
      error: rejectError,
    },
    compare: { open: compare, setOpen: setCompare, diff, error: diffError, loading: diffLoading },
  };
}
