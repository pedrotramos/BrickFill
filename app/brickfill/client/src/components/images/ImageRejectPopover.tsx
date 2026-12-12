import { useId, useState, type ReactNode } from 'react';
import { Button, Label, Popover, PopoverContent, PopoverTrigger, Textarea } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import { NOTE_MAX_LENGTH, REJECT_REASONS, rejectProblem, restoreProblem, type RejectDraft } from '../../lib/images';
import { ChoiceRows } from './ChoiceRows';
import { TOUCH, TOUCH_BUTTON } from './touch';

/**
 * Reject with a reason (design 4.6, rule 8): the six reasons as whole rows, a note that "Other" requires. Inline popover,
 * not a modal. The draft lives here until it is sent or closed.
 */
export function ImageRejectPopover({
  open,
  onOpenChange,
  onSubmit,
  busy,
  error,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (draft: RejectDraft) => void;
  busy: boolean;
  error: string | null;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<RejectDraft>({ reasonCode: null, note: '' });
  const [tried, setTried] = useState(false);
  const problem = rejectProblem(draft);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setDraft({ reasonCode: null, note: '' });
          setTried(false);
        }
        onOpenChange(next);
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(24rem,calc(100vw-1.5rem))] space-y-3"
        data-testid="image-reject-popover"
        side="top"
        sideOffset={8}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[role="radio"]')?.focus();
        }}
      >
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            setTried(true);
            if (!problem) onSubmit(draft);
          }}
        >
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold">{t('images:reject.title')}</h3>
            <p className="text-xs text-muted-foreground">{t('images:reject.description')}</p>
          </div>
          <ChoiceRows
            choices={REJECT_REASONS.map((reason) => ({
              value: reason,
              label: t(`images:reject.reasons.${reason}`),
              testId: `image-reject-reason-${reason}`,
            }))}
            label={t('images:reject.title')}
            value={draft.reasonCode}
            onChange={(reasonCode) => setDraft({ ...draft, reasonCode })}
          />
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <Label htmlFor={`${id}-note`}>
                {draft.reasonCode === 'OTHER' ? t('images:reject.noteRequired') : t('images:reject.note')}
              </Label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {draft.note.length}/{NOTE_MAX_LENGTH}
              </span>
            </div>
            <Textarea
              aria-invalid={tried && problem === 'NOTE'}
              className={TOUCH}
              data-testid="image-reject-note"
              id={`${id}-note`}
              maxLength={NOTE_MAX_LENGTH}
              rows={2}
              value={draft.note}
              onChange={(event) => setDraft({ ...draft, note: event.target.value })}
            />
          </div>
          {(tried && problem) || error ? (
            <p className="text-sm text-destructive" data-testid="image-reject-error" role="alert">
              {error ?? t(`images:reject.problem.${problem}`)}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              className={TOUCH_BUTTON}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              {t('images:reject.cancel')}
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-reject-confirm"
              disabled={busy}
              size="sm"
              type="submit"
              variant="destructive"
            >
              {busy ? t('common:actions.saving') : t('images:reject.submit')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** Restore a rejected image with a reason that goes to the audit (an agent's rejection is never final). */
export function ImageRestorePopover({
  onSubmit,
  busy,
  error,
  testId,
}: {
  onSubmit: (reason: string) => void;
  busy: boolean;
  error: string | null;
  testId: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const problem = restoreProblem(reason);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setReason('');
          setTried(false);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button className={TOUCH_BUTTON} data-testid={testId} size="sm" type="button" variant="outline">
          {t('images:rejected.restore')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(22rem,calc(100vw-1.5rem))]" data-testid="image-restore-popover">
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            setTried(true);
            if (!problem) onSubmit(reason);
          }}
        >
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold">{t('images:rejected.restoreTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('images:rejected.restoreDescription')}</p>
          </div>
          <Label htmlFor={`${id}-reason`}>{t('images:rejected.restoreReason')}</Label>
          <Textarea
            aria-invalid={tried && problem !== null}
            className={TOUCH}
            data-testid="image-restore-reason"
            id={`${id}-reason`}
            maxLength={NOTE_MAX_LENGTH}
            rows={2}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          {(tried && problem) || error ? (
            <p className="text-sm text-destructive" role="alert">
              {error ?? t('images:rejected.reasonRequired')}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button className={TOUCH_BUTTON} size="sm" type="button" variant="ghost" onClick={() => setOpen(false)}>
              {t('images:reject.cancel')}
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-restore-confirm"
              disabled={busy}
              size="sm"
              type="submit"
            >
              {t('images:rejected.restoreSubmit')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
