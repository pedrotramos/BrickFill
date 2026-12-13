import { useId, useMemo } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Kbd,
  KbdGroup,
  Label,
  Switch,
} from '@databricks/appkit-ui/react';
import { useTranslation } from '../i18n/react';
import { useReturnFocus } from '../lib/return-focus';
import {
  SHORTCUTS,
  detectPlatform,
  setSingleKeysEnabled,
  shortcutGroups,
  useSingleKeysEnabled,
} from '../lib/shortcuts';

/** The ? dialog, generated from the registry (help cannot drift), with the switch for single-key shortcuts. */
export function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const enabled = useSingleKeysEnabled();
  const switchId = useId();
  const groups = useMemo(() => shortcutGroups(SHORTCUTS, detectPlatform()), []);
  const returnFocus = useReturnFocus(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-3xl"
        data-testid="shortcuts-dialog"
        onCloseAutoFocus={returnFocus}
      >
        <DialogHeader>
          <DialogTitle>{t('shortcuts:title')}</DialogTitle>
          <DialogDescription>{t('shortcuts:description')}</DialogDescription>
        </DialogHeader>
        <div className="flex items-start gap-3 rounded-md border p-3">
          <Switch
            aria-describedby={`${switchId}-hint`}
            checked={enabled}
            data-testid="shortcuts-single-keys"
            id={switchId}
            onCheckedChange={setSingleKeysEnabled}
          />
          <div className="space-y-0.5">
            <Label htmlFor={switchId}>{t('shortcuts:singleKeys')}</Label>
            <p className="text-xs text-muted-foreground" id={`${switchId}-hint`}>
              {t('shortcuts:singleKeysHint')}
            </p>
          </div>
        </div>
        <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {groups.map((group) => (
            <section aria-labelledby={`${switchId}-${group.id}`} key={group.id}>
              <h3 className="mb-1.5 text-sm font-semibold" id={`${switchId}-${group.id}`}>
                {t(group.labelKey)}
              </h3>
              <dl className="space-y-1">
                {group.items.map((item) => (
                  <div className="flex items-center justify-between gap-3 text-sm" key={item.id}>
                    <dt className="text-muted-foreground">{t(item.labelKey)}</dt>
                    <dd className="flex shrink-0 items-center gap-1">
                      {item.keys.map((combo, index) => (
                        <span className="flex items-center gap-1" key={combo.join('+')}>
                          {index > 0 ? (
                            <span className="text-xs text-muted-foreground">{t('shortcuts:then')}</span>
                          ) : null}
                          <KbdGroup>
                            {combo.map((part) => (
                              <Kbd key={part}>{part}</Kbd>
                            ))}
                          </KbdGroup>
                        </span>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
