import { useId, type ReactNode } from 'react';
import { Button, Label, Popover, PopoverAnchor, PopoverContent, Textarea } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import {
  CLEAR_QUICK_REASONS,
  CLEAR_REASON_MAX_LENGTH,
  CLEAR_REASON_MIN_LENGTH,
  clearReasonProblem,
} from '../../lib/decision';

/**
 * Clear value (R): the value stays out of the publication, the field stays empty and flagged, and the reason goes to
 * the audit trail (3 to 500 characters). Five quick reasons fill the text, which is the person's to edit; typing is
 * enough too. An inline popover, not a modal; what was typed stays until it is saved.
 */
export function ClearPopover({
  open,
  attributeName,
  text,
  error,
  busy,
  onTextChange,
  onSubmit,
  onCancel,
  children,
}: {
  open: boolean;
  attributeName: string;
  text: string;
  error: string | null;
  busy: boolean;
  onTextChange: (text: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  /** The anchor the popover opens from. */
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const problem = clearReasonProblem(text);
  return (
    <Popover open={open} onOpenChange={(next) => !next && onCancel()}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        align="end"
        className="w-[min(26rem,calc(100vw-2rem))] space-y-4"
        data-testid="clear-popover"
        side="bottom"
        sideOffset={8}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).querySelector<HTMLElement>('textarea')?.focus();
        }}
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!problem) onSubmit();
          }}
        >
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">{t('review:clear.title', { attribute: attributeName })}</h3>
            <p className="text-xs text-muted-foreground">{t('review:clear.description')}</p>
          </div>
          <div aria-label={t('review:clear.quickLabel')} className="flex flex-wrap gap-1.5" role="group">
            {CLEAR_QUICK_REASONS.map((reason) => {
              const label = t(`review:clear.quick.${reason}`);
              return (
                <Button
                  aria-pressed={text.trim() === label}
                  className="touch-min h-auto px-2.5 py-1 text-xs font-normal"
                  data-testid={`clear-quick-${reason}`}
                  key={reason}
                  size="sm"
                  type="button"
                  variant={text.trim() === label ? 'secondary' : 'outline'}
                  onClick={() => onTextChange(label)}
                >
                  {label}
                </Button>
              );
            })}
          </div>
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <Label htmlFor={`${id}-reason`}>{t('review:clear.reasonLabel')}</Label>
              <span
                className={`text-xs tabular-nums ${text.trim().length > CLEAR_REASON_MAX_LENGTH ? 'text-destructive' : 'text-muted-foreground'}`}
              >
                {text.trim().length}/{CLEAR_REASON_MAX_LENGTH}
              </span>
            </div>
            <Textarea
              aria-invalid={problem === 'long'}
              data-testid="clear-reason"
              id={`${id}-reason`}
              rows={3}
              value={text}
              onChange={(event) => onTextChange(event.target.value)}
            />
          </div>
          {error ? (
            <p className="text-sm text-destructive" data-testid="clear-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 text-xs text-muted-foreground" role="status">
              {text.trim() && problem
                ? t(`review:clear.problem.${problem}`, { min: CLEAR_REASON_MIN_LENGTH, max: CLEAR_REASON_MAX_LENGTH })
                : null}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
                {t('common:actions.cancel')}
              </Button>
              <Button
                aria-disabled={problem !== null || busy}
                data-testid="clear-confirm"
                disabled={problem !== null || busy}
                size="sm"
                type="submit"
              >
                {busy ? t('common:actions.saving') : t('review:clear.confirm')}
              </Button>
            </div>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
