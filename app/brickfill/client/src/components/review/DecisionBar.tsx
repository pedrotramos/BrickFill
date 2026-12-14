import { useEffect, useState, type Ref } from 'react';
import { Link } from 'react-router';
import { Button, Kbd } from '@databricks/appkit-ui/react';
import { ArrowRight, CircleCheck, CircleX, ListChecks, Pencil, SkipForward, TriangleAlert, Undo2 } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { UNDO_SECONDS, undoSecondsLeft, type BlockerView, type GateReason, type RejectDraft } from '../../lib/decision';
import { detectPlatform } from '../../lib/shortcuts';
import { RejectPopover } from './RejectPopover';

/** What the bar says after a decision (Peak-End): the result, what is next, and ten seconds to take it back. */
export interface DecisionResult {
  kind: 'approve' | 'reject';
  /** When the decision was saved (ms), the start of the undo window. */
  at: number;
  /** The next product of the queue, or null at the end of it. */
  next: { ean: string; title: string } | null;
  /** Products decided in this session, for "Queue empty: N reviewed". */
  reviewed: number;
}

function ResultRow({
  result,
  busy,
  nextRef,
  onNext,
  onUndo,
}: {
  result: DecisionResult;
  busy: boolean;
  nextRef: Ref<HTMLButtonElement>;
  onNext: () => void;
  onUndo: () => void;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  const secondsLeft = undoSecondsLeft(result.at, now);
  useEffect(() => {
    if (undoSecondsLeft(result.at, Date.now()) === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [result.at]);
  const Icon = result.kind === 'approve' ? CircleCheck : CircleX;
  const headline = result.next
    ? t(result.kind === 'approve' ? 'review:result.approvedNext' : 'review:result.rejectedNext', {
        title: result.next.title,
      })
    : t(result.kind === 'approve' ? 'review:result.approved' : 'review:result.rejected');
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border bg-card px-4 py-3"
      data-testid="decision-result"
      role="status"
    >
      <Icon
        aria-hidden
        className={`h-5 w-5 shrink-0 motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:duration-300 ${result.kind === 'approve' ? 'text-success' : 'text-destructive'}`}
      />
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-sm font-semibold break-words" data-testid="decision-result-text">
          {headline}
        </p>
        {!result.next ? (
          <p className="text-xs text-muted-foreground" data-testid="queue-finished">
            {t('review:result.queueEmpty', { count: result.reviewed })}
          </p>
        ) : null}
      </div>
      <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
        {secondsLeft > 0 ? (
          <Button
            className="touch-min"
            data-testid="decision-undo"
            disabled={busy}
            title={t('review:result.undoHint', { seconds: UNDO_SECONDS })}
            variant="ghost"
            onClick={onUndo}
          >
            <Undo2 aria-hidden className="mr-1.5 h-4 w-4" />
            {t('review:result.undo')}
            <span className="ml-1 tabular-nums text-muted-foreground" data-testid="decision-undo-seconds">
              {secondsLeft}s
            </span>
          </Button>
        ) : null}
        {result.next ? (
          <Button ref={nextRef} className="touch-min" data-testid="decision-next" onClick={onNext}>
            {t('review:result.next')}
            <Kbd className="ml-2 bg-transparent text-primary-foreground ring-1 ring-inset ring-primary-foreground/40">
              ↵
            </Kbd>
            <ArrowRight aria-hidden className="ml-1 h-4 w-4" />
          </Button>
        ) : (
          <Button asChild className="touch-min">
            <Link data-testid="decision-back" ref={nextRef as Ref<HTMLAnchorElement>} to="/review">
              <ListChecks aria-hidden className="mr-2 h-4 w-4" />
              {t('review:result.backToQueue')}
            </Link>
          </Button>
        )}
      </div>
    </div>
  );
}

const GATE_TEXT: Record<Exclude<GateReason, 'blockers'>, string> = {
  loading: 'review:decision.loading',
  permission: 'review:decision.noPermission',
  busy: 'review:decision.saving',
};

/**
 * The decision (ui-spec §4.5.2): its own bordered region, Skip first and Approve last and largest (Serial Position,
 * Fitts), Reject between them as an outline, never red-filled. A disabled Approve always says why: the blockers sit
 * beside it as text and each one jumps to the item. After a decision it becomes the result row, with focus on Next;
 * nothing advances by itself.
 */
export function DecisionBar({
  blockers,
  blockerText,
  gate,
  busy,
  error,
  result,
  onJump,
  onApprove,
  onSkip,
  skipDisabled,
  reject,
  nextRef,
  onNext,
  onUndo,
  approveRef,
  decidedNotice,
  editing = false,
}: {
  blockers: BlockerView[];
  blockerText: (blocker: BlockerView) => string;
  gate: { disabled: boolean; reason: GateReason | null };
  busy: 'approve' | 'reject' | 'undo' | null;
  error: string | null;
  result: DecisionResult | null;
  onJump: (blocker: BlockerView) => void;
  onApprove: () => void;
  onSkip: () => void;
  skipDisabled: boolean;
  reject: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    draft: RejectDraft;
    onDraftChange: (draft: RejectDraft) => void;
    onSubmit: () => void;
    error: string | null;
    disabled: boolean;
  };
  nextRef: Ref<HTMLButtonElement>;
  onNext: () => void;
  onUndo: () => void;
  approveRef?: Ref<HTMLButtonElement>;
  /** Someone else decided this product meanwhile: say so, offer Next, and edit nothing. */
  decidedNotice?: { text: string; hasNext: boolean };
  /**
   * A value is being edited: its Cancel / Save bar is the one primary action, so Approve is demoted (outline, off, with
   * the reason in the status) instead of hidden, which would move the bar. Approving now would also leave the unsaved
   * edit out of what is approved.
   */
  editing?: boolean;
}) {
  const { t } = useTranslation();
  const mac = detectPlatform() === 'mac';
  const statusId = 'decision-status';

  if (result) {
    return (
      <div data-testid="decision-bar">
        <ResultRow busy={busy === 'undo'} nextRef={nextRef} result={result} onNext={onNext} onUndo={onUndo} />
      </div>
    );
  }

  if (decidedNotice) {
    return (
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border bg-card px-4 py-3"
        data-testid="decision-decided"
        role="status"
      >
        <CircleCheck aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 basis-60 text-sm font-medium">{decidedNotice.text}</p>
        {decidedNotice.hasNext ? (
          <Button className="touch-min" data-testid="decision-next" ref={nextRef} onClick={onNext}>
            {t('review:decided.next')}
            <ArrowRight aria-hidden className="ml-2 h-4 w-4" />
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">{t('review:decided.none')}</p>
        )}
      </div>
    );
  }

  const blocked = gate.reason === 'blockers';
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border bg-card px-4 py-3"
      data-testid="decision-bar"
      role="region"
      aria-label={t('review:decision.region')}
    >
      <div
        className={`min-w-0 flex-1 basis-72 ${blocked || gate.reason || error || editing ? '' : 'hidden sm:block'}`}
        id={statusId}
      >
        {editing ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="decision-editing">
            <Pencil aria-hidden className="h-4 w-4 shrink-0" />
            {t('review:decision.editing')}
          </p>
        ) : blocked ? (
          <div
            className="flex items-start gap-2.5 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning"
            data-testid="decision-blockers"
          >
            <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <p className="font-semibold" data-testid="decision-blockers-count">
                {t('review:decision.toResolve', { count: blockers.length })}
              </p>
              <ul className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                {blockers.map((blocker) => (
                  <li key={blocker.id}>
                    <button
                      className="touch-min min-h-0 text-left font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`blocker-${blocker.code}`}
                      type="button"
                      onClick={() => onJump(blocker)}
                    >
                      {blockerText(blocker)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : gate.reason && gate.reason !== 'busy' && gate.reason !== 'blockers' ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="decision-gate-reason">
            {t(GATE_TEXT[gate.reason])}
          </p>
        ) : (
          <p className="hidden items-center gap-2 text-sm text-muted-foreground sm:flex" data-testid="decision-ready">
            <CircleCheck aria-hidden className="h-4 w-4 text-success" />
            {t('review:decision.ready')}
          </p>
        )}
        {error ? (
          <p className="mt-2 text-sm text-destructive" data-testid="decision-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
        <Button
          className="touch-min"
          data-testid="decision-skip"
          disabled={skipDisabled || busy !== null}
          title={t('review:decision.skipHint')}
          variant="ghost"
          onClick={onSkip}
        >
          <SkipForward aria-hidden className="mr-1.5 h-4 w-4" />
          {t('review:decision.skip')}
        </Button>
        <RejectPopover
          busy={busy === 'reject'}
          draft={reject.draft}
          error={reject.error}
          open={reject.open}
          onDraftChange={reject.onDraftChange}
          onOpenChange={reject.onOpenChange}
          onSubmit={reject.onSubmit}
        >
          <Button
            aria-keyshortcuts="Shift+R"
            className="touch-min"
            data-testid="decision-reject"
            disabled={reject.disabled || busy !== null}
            variant="outline"
          >
            {t('review:decision.reject')}
            <Kbd className="ml-2 hidden sm:inline-flex">⇧R</Kbd>
          </Button>
        </RejectPopover>
        <Button
          ref={approveRef}
          aria-describedby={statusId}
          aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}
          className="touch-min min-w-0 flex-1 sm:min-w-36 sm:flex-none"
          data-testid="decision-approve"
          disabled={gate.disabled || editing}
          variant={editing ? 'outline' : 'default'}
          onClick={onApprove}
        >
          {busy === 'approve' ? t('common:actions.saving') : t('review:decision.approve')}
          <Kbd
            className={`ml-2 hidden bg-transparent ring-1 ring-inset sm:inline-flex ${
              editing ? 'text-muted-foreground ring-border' : 'text-primary-foreground ring-primary-foreground/40'
            }`}
          >
            {mac ? '⌘↵' : 'Ctrl ↵'}
          </Kbd>
        </Button>
      </div>
    </div>
  );
}
