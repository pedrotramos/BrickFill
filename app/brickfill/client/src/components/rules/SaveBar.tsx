import { useState } from 'react';
import { Button, Input, Label } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';

/**
 * The sticky save bar of every editor (ui-spec §4.9): an "Unsaved changes" dot with words, what the save writes to,
 * an optional reason, Discard and Save. It sits above the phone tab bar and never covers the last rule.
 */
export function SaveBar({
  count,
  writes,
  reason,
  saving,
  blocked,
  onReason,
  onDiscard,
  onSave,
}: {
  count: number;
  /** One line per record the save writes ("template “Headphones” (revision 4 → 5)"). */
  writes: string[];
  reason: string;
  saving: boolean;
  /** Edited rules no record can take: Save stays off. */
  blocked: boolean;
  onReason: (value: string) => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  // phones keep the bar short: the reason sits behind "Add a reason" until it is wanted or already typed
  const [reasonOpen, setReasonOpen] = useState(false);
  const showReason = reasonOpen || reason.length > 0;
  return (
    <div
      className="sticky bottom-[var(--sticky-bottom)] z-20 -mx-4 border-t bg-background/95 px-4 py-3 shadow-[0_-6px_16px_-10px_rgb(0_0_0/0.25)] backdrop-blur supports-[backdrop-filter]:bg-background/85 md:-mx-8 md:px-8"
      data-testid="rules-save-bar"
      role="region"
      aria-label={t('rules:saveBar.unsaved')}
    >
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex items-center gap-2 text-sm font-medium" role="status">
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-warning" />
            {t('rules:saveBar.unsaved')} · {t('rules:saveBar.changes', { count })}
          </p>
          {writes.length ? (
            <p className="truncate text-xs text-muted-foreground" title={writes.join(' · ')}>
              {t('rules:saveBar.writes')}: {writes.join(' · ')}
            </p>
          ) : null}
        </div>
        <div className={`min-w-0 basis-60 ${showReason ? '' : 'hidden sm:block'}`}>
          <Label className="sr-only" htmlFor="rules-save-reason">
            {t('rules:saveBar.reasonLabel')}
          </Label>
          <Input
            disabled={saving}
            id="rules-save-reason"
            maxLength={500}
            placeholder={t('rules:saveBar.reasonPlaceholder')}
            value={reason}
            onChange={(event) => onReason(event.target.value)}
          />
        </div>
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          {showReason ? null : (
            <Button className="sm:hidden" type="button" variant="ghost" onClick={() => setReasonOpen(true)}>
              {t('rules:saveBar.addReason')}
            </Button>
          )}
          <Button data-testid="rules-discard" disabled={saving} type="button" variant="outline" onClick={onDiscard}>
            {t('rules:saveBar.discard')}
          </Button>
          <Button data-testid="rules-save" disabled={saving || blocked} type="button" onClick={onSave}>
            {saving ? t('rules:saveBar.saving') : t('rules:saveBar.save')}
          </Button>
        </div>
      </div>
    </div>
  );
}
