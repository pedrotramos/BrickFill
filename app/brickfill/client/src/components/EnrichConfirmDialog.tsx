import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Skeleton,
  Spinner,
} from '@databricks/appkit-ui/react';
import { AlertCircle, Lock, X } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useTranslation } from '../i18n/react';
import { ApiError } from '../lib/api-errors';
import { errorText } from '../lib/api-errors';
import { PlanStaleError, confirmPlan, requestPlan, type EnrichmentRequest, type PlanRequest } from '../lib/enrichment';
import {
  confirmBody,
  confirmationState,
  describeChanges,
  followStartedRun,
  newIdempotencyKey,
  planRunCount,
  planTitles,
  replanEans,
  type DescribedChange,
  type Plan,
  type PlanItem,
} from '../lib/enrichment-plan';
import { formatNumber } from '../lib/formatters';
import {
  CostCard,
  ImagesChoice,
  RulesApplied,
  SkippedCard,
  StaleNotice,
  WillRunCard,
} from './enrich-confirm/PlanSections';

type Phase = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; plan: Plan };

/**
 * The confirmation before anything is spent (ui-spec 4.4). It always asks the server for a dry-run plan first and shows
 * what will run, what reopens a review, what is skipped and why, the cost range and the limits. Confirming sends the
 * plan's id, so what was shown is what runs; a 409 means the plan changed meanwhile and the dialog refreshes itself and
 * says what moved. Focus starts on the title, so a stray Enter cannot spend credits.
 */
export function EnrichConfirmDialog({
  eans,
  request,
  title,
  onClose,
  onStarted,
}: {
  /** Products to enrich; the dialog is open while the list is not empty (or a `request` is given). */
  eans: string[];
  /** Instead of `eans`: a scope the server resolves, or the retry of a run. */
  request?: PlanRequest | null;
  /** Overrides the title (for example "Test before saving"). */
  title?: string;
  onClose: () => void;
  onStarted: (request: EnrichmentRequest) => void;
}) {
  const asked = useMemo<PlanRequest | null>(
    () => request ?? (eans.length > 0 ? { kind: 'eans', eans } : null),
    [request, eans]
  );
  const open = asked !== null;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [includeReopens, setIncludeReopens] = useState(true);
  const [reduced, setReduced] = useState(false);
  const [collectImages, setCollectImages] = useState(true);
  const [stale, setStale] = useState<DescribedChange[] | null>(null);
  const [starting, setStarting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** What had focus when the dialog opened, and whether the request was made: where focus goes back to. */
  const opener = useRef<HTMLElement | null>(null);
  const confirmed = useRef(false);
  const abort = useRef<AbortController | null>(null);
  /** The products of the first plan: what "include the reviewed products" goes back to. */
  const allEans = useRef<string[]>([]);
  /** The reviewed products of the first plan, so the card stays when they are left out. */
  const [reviewed, setReviewed] = useState<PlanItem[]>([]);
  /** The request that made the plan on screen: what a refresh asks again. */
  const current = useRef<PlanRequest | null>(null);
  /** One key per plan: the same plan sent again is the same request, a new plan is a new one. */
  const keys = useRef(new Map<string, string>());

  const load = useCallback(
    async (
      next: PlanRequest,
      options: { fresh: boolean; changesFrom?: Plan | null; changes?: DescribedChange[] | null }
    ) => {
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      current.current = next;
      if (options.fresh) setPhase({ kind: 'loading' });
      else setRefreshing(true);
      try {
        const plan = await requestPlan(next, controller.signal);
        if (controller.signal.aborted) return;
        if (options.fresh) {
          allEans.current = replanEans(plan, { withoutReopens: false });
          setReviewed(plan.reopens);
          setIncludeReopens(true);
          setCollectImages(plan.images.collectDefault);
        }
        setReduced(false);
        setStale(options.changes ?? null);
        setPhase({ kind: 'ready', plan });
      } catch (caught) {
        if (controller.signal.aborted) return;
        // the dialog never shows partial numbers: an error replaces them
        setPhase({ kind: 'error', message: errorText(caught, 'errors:ENRICHMENT_PLAN_FAILED') });
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    },
    []
  );

  // every time the dialog opens: a new key space, a fresh plan, nothing carried over from the last time
  const askedKey = asked ? JSON.stringify(asked) : null;
  useEffect(() => {
    if (!asked) return;
    keys.current = new Map();
    setSubmitError(null);
    setStale(null);
    setStarting(false);
    void load(asked, { fresh: true });
    return () => abort.current?.abort();
    // `asked` is derived from askedKey: reload only when the request itself changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedKey, load]);

  const plan = phase.kind === 'ready' ? phase.plan : null;
  const state = plan ? confirmationState(plan, { reduced }) : null;
  const total = plan ? plan.willRun.length + plan.reopens.length + plan.skipped.length : eansCount(asked);

  const keyFor = (planId: string) => {
    const known = keys.current.get(planId);
    if (known) return known;
    const created = newIdempotencyKey();
    keys.current.set(planId, created);
    return created;
  };

  const refreshAfterChange = async (previous: Plan, changes: DescribedChange[]) => {
    titleRef.current?.focus();
    await load(current.current ?? (asked as PlanRequest), { fresh: false, changesFrom: previous, changes });
  };

  const confirm = async () => {
    if (!plan || !state?.canConfirm || starting) return;
    setStarting(true);
    setSubmitError(null);
    try {
      const created = await confirmPlan(confirmBody(plan, keyFor(plan.planId), collectImages));
      confirmed.current = true;
      followStartedRun(created, { onStarted, navigate: (path) => void navigate(path) });
      onClose();
    } catch (caught) {
      if (caught instanceof PlanStaleError) {
        await refreshAfterChange(plan, describeChanges(caught.changes, planTitles(plan)));
      } else if (caught instanceof ApiError && caught.code === 'IDEMPOTENCY_KEY_REUSED') {
        // a request was already made under this key: ask again, the new plan shows what is already running
        keys.current.delete(plan.planId);
        setSubmitError(caught.message);
        await refreshAfterChange(plan, []);
      } else {
        setSubmitError(errorText(caught, 'errors:ENRICHMENT_QUEUE_FAILED'));
      }
    } finally {
      setStarting(false);
    }
  };

  const toggleReopens = (include: boolean) => {
    setIncludeReopens(include);
    const reopened = new Set(reviewed.map((item) => item.ean));
    const eansToPlan = include ? allEans.current : allEans.current.filter((ean) => !reopened.has(ean));
    if (eansToPlan.length === 0) return;
    void load({ kind: 'eans', eans: eansToPlan }, { fresh: false });
  };

  const label = (() => {
    if (!state) return t('enrichment:dialog.titleLoading');
    if (state.count === 0) return t('enrichment:dialog.nothingToRun');
    const retry = plan?.retryOf !== undefined;
    return t(retry ? 'enrichment:dialog.confirmRetry' : 'enrichment:dialog.confirm', { count: state.count });
  })();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !starting) onClose();
      }}
    >
      <DialogContent
        aria-busy={phase.kind === 'loading' || refreshing}
        className="flex max-h-[min(92dvh,48rem)] flex-col gap-0 p-0 sm:max-w-xl"
        data-testid="enrich-dialog"
        showCloseButton={false}
        onCloseAutoFocus={(event) => {
          // closed by any route (Escape, Cancel, the X, outside click, a confirmed request): focus does not fall on <body>
          event.preventDefault();
          returnFocus(opener.current, confirmed.current);
          opener.current = null;
          confirmed.current = false;
        }}
        onOpenAutoFocus={(event) => {
          // the title, not the primary button: a stray Enter must not spend credits
          event.preventDefault();
          confirmed.current = false;
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          titleRef.current?.focus();
        }}
      >
        {/* the standard button slot (AppKit's own close is a bare 16px icon): its hit area is the shared 44px rule */}
        <DialogClose asChild>
          <Button
            aria-label={t('enrichment:dialog.close')}
            className="touch-min absolute top-3 right-3"
            data-testid="enrich-close"
            disabled={starting}
            size="icon"
            variant="ghost"
          >
            <X aria-hidden className="h-4 w-4" />
          </Button>
        </DialogClose>
        <DialogHeader className="gap-1.5 px-6 pt-6 pb-3">
          <DialogTitle
            className="pr-10 text-xl leading-tight outline-none focus-visible:underline focus-visible:decoration-2 focus-visible:underline-offset-4"
            data-testid="enrich-dialog-title"
            ref={titleRef}
            tabIndex={-1}
          >
            {title ??
              (plan?.retryOf !== undefined
                ? t('enrichment:dialog.titleRetry', { count: total })
                : total > 0
                  ? t('enrichment:dialog.title', { count: total })
                  : t('enrichment:dialog.titleLoading'))}
          </DialogTitle>
          <DialogDescription className="flex items-center gap-1.5 text-sm" data-testid="enrich-nothing-spent">
            <Lock aria-hidden className="h-3.5 w-3.5 shrink-0" />
            {t('enrichment:dialog.nothingSpent')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-2" data-testid="enrich-dialog-body">
          {phase.kind === 'loading' ? (
            <div aria-live="polite" className="space-y-3" role="status">
              <span className="sr-only">{t('enrichment:dialog.preparing')}</span>
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-36 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          ) : null}

          {phase.kind === 'error' ? (
            <Alert data-testid="enrich-error" role="alert" variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription className="space-y-2">
                <p>{phase.message}</p>
                <p>{t('enrichment:dialog.planFailed')}</p>
                <Button
                  data-testid="enrich-retry-plan"
                  size="sm"
                  variant="outline"
                  onClick={() => void load(current.current ?? (asked as PlanRequest), { fresh: true })}
                >
                  {t('common:actions.retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {plan ? (
            <div aria-busy={refreshing} className={refreshing ? 'space-y-3 opacity-60' : 'space-y-3'}>
              {stale ? <StaleNotice changes={stale} /> : null}
              <WillRunCard
                busy={refreshing}
                canExclude={plan.willRun.length > 0}
                included={includeReopens}
                plan={plan}
                reviewed={reviewed}
                onInclude={toggleReopens}
              />
              <SkippedCard plan={plan} />
              {planRunCount(plan) > 0 || plan.skipped.length === 0 ? <CostCard plan={plan} /> : null}
              <ImagesChoice checked={collectImages} onChange={setCollectImages} />
              <RulesApplied plan={plan} onNavigate={onClose} />
            </div>
          ) : null}
        </div>

        <DialogFooter className="flex-col gap-3 border-t bg-card px-6 py-4 sm:flex-col sm:items-stretch">
          <div aria-live="polite" className="text-sm empty:hidden" data-testid="enrich-limit-reason" role="status">
            {plan && state ? <FooterNote plan={plan} state={state} /> : null}
            {submitError ? (
              <p className="text-destructive" data-testid="enrich-submit-error" role="alert">
                {submitError}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button data-testid="enrich-cancel" disabled={starting} variant="outline" onClick={onClose}>
              {t('enrichment:dialog.cancel')}
            </Button>
            {plan && state?.kind === 'overLimit' ? (
              <Button
                data-testid="enrich-reduce"
                disabled={refreshing || starting}
                variant="secondary"
                onClick={() => setReduced(true)}
              >
                {t('enrichment:dialog.reduce', { count: state.count })}
              </Button>
            ) : null}
            <Button
              data-testid="enrich-confirm"
              disabled={!state?.canConfirm || refreshing || starting}
              onClick={() => void confirm()}
            >
              {starting ? <Spinner className="mr-2 h-4 w-4" /> : null}
              {starting ? t('enrichment:dialog.starting') : label}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Gives focus back after the dialog closes. Cancel, Escape, the X and a click outside return to the control that
 * opened it. After a confirmed request that control is usually gone (the selection is cleared, the button becomes a
 * status), so focus goes to the "Follow in Runs" link of the banner, which is where the request now shows; failing that
 * to the page's main landmark, never to <body>.
 */
function returnFocus(opener: HTMLElement | null, confirmed: boolean) {
  const usable = (element: HTMLElement | null) =>
    element !== null && element.isConnected && !element.hasAttribute('disabled') && element.offsetParent !== null;
  const fallback = () => {
    const banner = document.querySelector<HTMLElement>('[data-testid="enrich-banner-runs"]');
    if (usable(banner)) return banner;
    const main = document.getElementById('main');
    if (main) {
      if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
      return main;
    }
    return null;
  };
  if (!confirmed && usable(opener)) {
    opener!.focus();
    return;
  }
  // the banner appears a moment after the request is registered: look again for a few frames before settling
  let frames = 0;
  const attempt = () => {
    const banner = document.querySelector<HTMLElement>('[data-testid="enrich-banner-runs"]');
    if (confirmed && usable(opener)) return opener!.focus();
    if (confirmed && usable(banner)) return banner!.focus();
    if ((frames += 1) < 10) return void requestAnimationFrame(attempt);
    fallback()?.focus();
  };
  attempt();
}

const eansCount = (request: PlanRequest | null): number => (request?.kind === 'eans' ? request.eans.length : 0);

/** Beside the buttons: why the primary is off, or what the reduction did. Never silent (ui-spec 4.4). */
function FooterNote({ plan, state }: { plan: Plan; state: ReturnType<typeof confirmationState> }) {
  const { t } = useTranslation();
  if (state.kind === 'overLimit') {
    return (
      <p className="text-warning" data-reason={state.limit}>
        {t(`enrichment:dialog.overLimit.${state.limit}`, {
          fit: formatNumber(state.count),
          over: formatNumber(state.over),
        })}
      </p>
    );
  }
  if (state.kind === 'blocked') {
    return (
      <p className="text-destructive" data-reason={state.limit}>
        {t(`enrichment:dialog.blocked.${state.limit}`, {
          used: formatNumber(plan.limits.userUsed),
          limit: formatNumber(plan.limits.userLimit ?? 0),
        })}
      </p>
    );
  }
  if (state.kind === 'nothing') return <p className="text-muted-foreground">{t('enrichment:dialog.nothing')}</p>;
  if (plan.skipped.some((skip) => skip.reason === 'USER_LIMIT' || skip.reason === 'BUDGET')) {
    return <p className="text-muted-foreground">{t('enrichment:dialog.reduced', { count: state.count })}</p>;
  }
  return null;
}
