import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  Button,
  Kbd,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
  Textarea,
} from '@databricks/appkit-ui/react';
import { ArrowRight, CircleCheck, CircleX, TriangleAlert } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { NOTE_MAX_LENGTH, REJECT_REASONS, isRejectReason, rejectProblem, type RejectDraft } from '../../lib/decision';
import { sampleDraftKey, sampleDrafts } from '../../lib/sample-draft';
import { batchLink, sampleLink } from '../../lib/batch';
import { useShortcuts } from '../../lib/shortcuts';
import type { SampleMode } from './use-sample-mode';

/**
 * The defect draft of the product on screen, kept in the page's draft store (lib/sample-draft) rather than in this bar:
 * the bar unmounts when access goes away and mounts again when it comes back, and what was typed must still be there.
 */
function useSampleDraft(batchId: string | null, ean: string | null) {
  const key = batchId && ean ? sampleDraftKey(batchId, ean) : null;
  useEffect(() => {
    if (key) sampleDrafts.claim(key);
  }, [key]);
  const draft = useSyncExternalStore(sampleDrafts.subscribe, () => sampleDrafts.read(key ?? ''));
  const setDraft = useCallback((next: RejectDraft) => key && sampleDrafts.write(key, next), [key]);
  const clearDraft = useCallback(() => key && sampleDrafts.clear(key), [key]);
  return { draft, setDraft, clearDraft };
}

/**
 * What a person says about a sample product: it passes, or it has a defect and why. Defect is an outline and sits
 * first, Pass is the one filled button and sits last (Serial Position, Von Restorff), like Reject and Approve in the
 * normal decision bar. Nothing advances by itself: after a verdict focus lands on "Next sample product".
 */
export function SampleDecisionBar({ sample }: { sample: SampleMode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const id = useId();
  const { draft, setDraft, clearDraft } = useSampleDraft(sample.batchId, sample.item?.ean ?? null);
  const [defectOpen, onDefectOpenChange] = useState(false);
  const nextRef = useRef<HTMLButtonElement>(null);
  const problem = rejectProblem(draft);
  const judged = sample.justJudged;

  // after a verdict the focus goes to what comes next, so Enter continues and nothing else moves
  useEffect(() => {
    if (judged) nextRef.current?.focus();
  }, [judged]);

  // A passes and R opens the defect reasons, while the product waits for a verdict
  const waiting = sample.item !== null && !judged && !sample.saving;
  useShortcuts('batch', {
    'batch.pass': () => {
      if (waiting) void sample.judge({ verdict: 'PASS' });
    },
    'batch.defect': () => {
      if (waiting) onDefectOpenChange(true);
    },
  });

  if (!sample.batch || !sample.item) return null;
  const batchId = sample.batchId!;
  const finished = sample.next === null;

  if (judged) {
    const defect = judged === 'DEFECT';
    const Icon = defect ? CircleX : CircleCheck;
    return (
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border bg-card px-4 py-3"
        data-testid="sample-result"
        role="status"
      >
        <Icon aria-hidden className={`h-5 w-5 shrink-0 ${defect ? 'text-destructive' : 'text-success'}`} />
        <div className="min-w-0 flex-1 basis-60">
          <p className="text-sm font-semibold" data-testid="sample-result-text">
            {defect ? t('batch:mode.defected') : t('batch:mode.passed')}
          </p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {sample.progress
              ? `${t('batch:sample.progress', { reviewed: sample.progress.reviewed, total: sample.progress.total })} · ${t('batch:sample.defects', { defects: sample.progress.defects, max: sample.progress.maxDefects })}`
              : ''}
          </p>
          {finished ? (
            <p className="text-xs text-muted-foreground" data-testid="sample-finished">
              {t('batch:mode.done')}
            </p>
          ) : null}
        </div>
        <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
          <Button className="touch-min" data-testid="sample-change" variant="ghost" onClick={sample.again}>
            {t('batch:mode.change')}
          </Button>
          {finished ? (
            <Button asChild className="touch-min">
              <Link data-testid="sample-finish" to={batchLink(batchId)}>
                {t('batch:mode.finish')}
              </Link>
            </Button>
          ) : (
            <Button
              ref={nextRef}
              className="touch-min"
              data-testid="sample-next"
              onClick={() => void navigate(sampleLink(sample.next!, batchId))}
            >
              {t('batch:mode.next')}
              <Kbd className="ml-2 bg-primary-foreground/15 text-primary-foreground">↵</Kbd>
              <ArrowRight aria-hidden className="ml-1 h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
    );
  }

  const defect = async () => {
    if (problem || !draft.reason) return;
    const saved = await sample.judge({ verdict: 'DEFECT', defectReason: draft.reason, note: draft.note });
    if (saved) {
      onDefectOpenChange(false);
      clearDraft();
    }
  };
  const current = sample.item.verdict;

  return (
    <div
      aria-label={t('batch:mode.title')}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border bg-card px-4 py-3"
      data-testid="sample-decision"
      role="region"
    >
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-sm text-muted-foreground" data-testid="sample-pending">
          {current === 'PASS'
            ? t('batch:mode.passed')
            : current === 'DEFECT'
              ? t('batch:mode.defected')
              : t('batch:mode.pending')}
        </p>
        {sample.saveError ? (
          <p className="mt-1 flex items-start gap-2 text-sm text-destructive" data-testid="sample-error" role="alert">
            <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            {t('batch:mode.saveFailed')}: {sample.saveError}
          </p>
        ) : null}
      </div>
      <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
        <Popover open={defectOpen} onOpenChange={onDefectOpenChange}>
          <PopoverTrigger asChild>
            <Button
              aria-keyshortcuts="R"
              className="touch-min"
              data-testid="sample-defect"
              disabled={sample.saving}
              variant="outline"
            >
              {t('batch:mode.defect')}
              <Kbd className="ml-2 hidden sm:inline-flex">R</Kbd>
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-[min(24rem,calc(100vw-2rem))] space-y-4"
            data-testid="sample-defect-popover"
            side="top"
            sideOffset={8}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              (event.currentTarget as HTMLElement)
                .querySelector<HTMLElement>('[role="radio"][aria-checked="true"], [role="radio"]')
                ?.focus();
            }}
          >
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                void defect();
              }}
            >
              <fieldset className="space-y-2">
                <legend className="text-sm font-semibold">{t('batch:mode.defectTitle')}</legend>
                <p className="text-xs text-muted-foreground">{t('batch:mode.defectDescription')}</p>
                <RadioGroup
                  aria-label={t('batch:mode.defectTitle')}
                  className="gap-1"
                  value={draft.reason ?? ''}
                  onValueChange={(value) => isRejectReason(value) && setDraft({ ...draft, reason: value })}
                >
                  {REJECT_REASONS.map((reason) => (
                    <Label
                      className={`touch-min flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm font-normal transition-colors hover:bg-muted/60 ${
                        draft.reason === reason ? 'border-ring bg-muted/50' : 'border-transparent'
                      }`}
                      htmlFor={`${id}-${reason}`}
                      key={reason}
                    >
                      <RadioGroupItem
                        // the radio keeps its 16px look; its invisible hit area grows to 44 x 44 (the row label around it is the visible target)
                        className="touch-target after:-inset-[15px]!"
                        data-testid={`sample-reason-${reason}`}
                        id={`${id}-${reason}`}
                        value={reason}
                      />
                      {t(`review:reject.reason.${reason}`)}
                    </Label>
                  ))}
                </RadioGroup>
              </fieldset>
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor={`${id}-note`}>
                    {draft.reason === 'OTHER' ? t('review:reject.noteRequired') : t('review:reject.noteOptional')}
                  </Label>
                  <span
                    className={`text-xs tabular-nums ${draft.note.length > NOTE_MAX_LENGTH ? 'text-destructive' : 'text-muted-foreground'}`}
                  >
                    {draft.note.length}/{NOTE_MAX_LENGTH}
                  </span>
                </div>
                <Textarea
                  aria-invalid={problem === 'note' || problem === 'tooLong'}
                  data-testid="sample-note"
                  id={`${id}-note`}
                  rows={3}
                  value={draft.note}
                  onChange={(event) => setDraft({ ...draft, note: event.target.value })}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 text-xs text-muted-foreground" role="status">
                  {problem === 'tooLong' || problem === 'note' ? t(`review:reject.problem.${problem}`) : ''}
                </p>
                <div className="flex shrink-0 items-center gap-2">
                  <Button size="sm" type="button" variant="ghost" onClick={() => onDefectOpenChange(false)}>
                    {t('common:actions.cancel')}
                  </Button>
                  <Button
                    aria-disabled={problem !== null || sample.saving}
                    data-testid="sample-defect-confirm"
                    disabled={problem !== null || sample.saving}
                    size="sm"
                    type="submit"
                    variant="destructive"
                  >
                    {sample.saving ? t('batch:mode.saving') : t('batch:mode.defectConfirm')}
                  </Button>
                </div>
              </div>
            </form>
          </PopoverContent>
        </Popover>
        <Button
          aria-keyshortcuts="A"
          className="touch-min min-w-0 flex-1 sm:min-w-36 sm:flex-none"
          data-testid="sample-pass"
          disabled={sample.saving}
          onClick={() => void sample.judge({ verdict: 'PASS' })}
        >
          {sample.saving ? t('batch:mode.saving') : t('batch:mode.pass')}
          <Kbd className="ml-2 hidden bg-primary-foreground/15 text-primary-foreground sm:inline-flex">A</Kbd>
        </Button>
      </div>
    </div>
  );
}
