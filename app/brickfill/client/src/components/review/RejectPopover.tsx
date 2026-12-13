import { useId, type ReactNode } from 'react';
import {
  Button,
  Checkbox,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
  Textarea,
} from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import {
  NOTE_MAX_LENGTH,
  REJECT_REASONS,
  isRejectReason,
  rejectProblem,
  type RejectDraft,
  type RejectProblem,
} from '../../lib/decision';

/**
 * Reject with a reason (Uber's one-tap rating with a short list): exactly five reasons, a note that is required only
 * for "Other", and an optional "suggest as a rule". An inline popover, not a modal (Flow). What was typed stays in the
 * parent's draft, so a refused save never loses it.
 */
export function RejectPopover({
  open,
  onOpenChange,
  draft,
  onDraftChange,
  onSubmit,
  busy,
  error,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: RejectDraft;
  onDraftChange: (draft: RejectDraft) => void;
  onSubmit: () => void;
  busy: boolean;
  error: string | null;
  /** The trigger: the Reject button. */
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const problem = rejectProblem(draft);
  const hint = (value: RejectProblem | null) => (value ? t(`review:reject.problem.${value}`) : null);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(24rem,calc(100vw-2rem))] space-y-4"
        data-testid="reject-popover"
        side="top"
        sideOffset={8}
        onOpenAutoFocus={(event) => {
          // the reason list is the first thing to answer: focus its selected (or first) option
          event.preventDefault();
          const root = event.currentTarget as HTMLElement;
          root.querySelector<HTMLElement>('[role="radio"][aria-checked="true"], [role="radio"]')?.focus();
        }}
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!problem) onSubmit();
          }}
        >
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">{t('review:reject.title')}</legend>
            <p className="text-xs text-muted-foreground">{t('review:reject.description')}</p>
            <RadioGroup
              aria-label={t('review:reject.title')}
              className="gap-1"
              value={draft.reason ?? ''}
              onValueChange={(value) => isRejectReason(value) && onDraftChange({ ...draft, reason: value })}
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
                    // 16px to look at, 44 x 44 to touch: the invisible hit area grows around it (coarse pointers only)
                    className="touch-target after:-inset-[15px]!"
                    data-testid={`reject-reason-${reason}`}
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
              data-testid="reject-note"
              id={`${id}-note`}
              rows={3}
              value={draft.note}
              onChange={(event) => onDraftChange({ ...draft, note: event.target.value })}
            />
          </div>
          <div className="flex items-start gap-2.5">
            <Checkbox
              checked={draft.suggestRule}
              className="touch-target after:-inset-[15px]!"
              data-testid="reject-suggest-rule"
              id={`${id}-rule`}
              onCheckedChange={(checked) => onDraftChange({ ...draft, suggestRule: checked === true })}
            />
            <div className="space-y-0.5">
              <Label className="font-normal" htmlFor={`${id}-rule`}>
                {t('review:reject.suggestRule')}
              </Label>
              <p className="text-xs text-muted-foreground">{t('review:reject.suggestRuleHint')}</p>
            </div>
          </div>
          {error ? (
            <p className="text-sm text-destructive" data-testid="reject-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 text-xs text-muted-foreground" role="status">
              {hint(problem === 'tooLong' || problem === 'note' ? problem : null)}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button
                aria-disabled={problem !== null || busy}
                data-testid="reject-confirm"
                disabled={problem !== null || busy}
                size="sm"
                type="submit"
                variant="destructive"
              >
                {busy ? t('common:actions.saving') : t('review:reject.confirm')}
              </Button>
            </div>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
