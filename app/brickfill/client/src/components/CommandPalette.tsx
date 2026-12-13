import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import { Keyboard, PackageOpen } from 'lucide-react';
import { useTranslation } from '../i18n/react';
import { useReturnFocus } from '../lib/return-focus';
import { SHORTCUTS, detectPlatform, formatCombo } from '../lib/shortcuts';
import { NAV_ICONS } from './AppShell/icons';
import { NAV_ITEMS, paletteGtin } from './AppShell/navigation';

/**
 * ⌘/Ctrl+K: go to any destination, or open a product by GTIN (typed with spaces or hyphens, Postel). Other screens
 * may add their actions later; the palette never runs anything that spends credits without its own confirmation.
 */
export function CommandPalette({
  open,
  onOpenChange,
  onShortcuts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onShortcuts: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const gtin = paletteGtin(query);
  const platform = detectPlatform();
  // a choice that navigates leaves focus to the new page; only a dismissed palette gives it back
  const navigating = useRef(false);
  const returnFocus = useReturnFocus(open, () => navigating.current);
  useEffect(() => {
    if (open) navigating.current = false;
  }, [open]);

  const close = (open: boolean) => {
    if (!open) setQuery('');
    onOpenChange(open);
  };
  const go = (to: string) => {
    navigating.current = true;
    close(false);
    void navigate(to);
  };
  const sequence = (id?: string) => {
    const shortcut = SHORTCUTS.find((item) => item.id === id);
    return shortcut ? shortcut.keys.map((combo) => formatCombo(combo, platform).join('')).join(' ') : null;
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="overflow-hidden p-0" data-testid="command-palette" onCloseAutoFocus={returnFocus}>
        <DialogTitle className="sr-only">{t('common:palette.title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('common:palette.description')}</DialogDescription>
        <Command label={t('common:palette.title')}>
          <CommandInput
            aria-label={t('common:palette.placeholder')}
            onValueChange={setQuery}
            placeholder={t('common:palette.placeholder')}
            value={query}
          />
          <CommandList>
            <CommandEmpty>{t('common:palette.empty')}</CommandEmpty>
            {gtin ? (
              <CommandGroup heading={t('common:palette.products')}>
                <CommandItem
                  data-testid="palette-open-product"
                  forceMount
                  onSelect={() => go(`/review/${encodeURIComponent(gtin)}`)}
                  value={`gtin-${gtin}`}
                >
                  <PackageOpen aria-hidden />
                  {t('common:palette.openProduct', { gtin })}
                </CommandItem>
              </CommandGroup>
            ) : null}
            <CommandGroup heading={t('common:palette.pages')}>
              {NAV_ITEMS.map((item) => {
                const Icon = NAV_ICONS[item.icon];
                const keys = sequence(item.shortcut);
                return (
                  <CommandItem
                    data-testid={`palette-go-${item.id}`}
                    key={item.id}
                    onSelect={() => go(item.to)}
                    value={`${item.id} ${t(item.labelKey)}`}
                  >
                    <Icon aria-hidden />
                    {t(item.labelKey)}
                    {keys ? <CommandShortcut>{keys}</CommandShortcut> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            <CommandGroup heading={t('common:palette.actions')}>
              <CommandItem
                onSelect={() => {
                  close(false);
                  onShortcuts();
                }}
                value={`shortcuts ${t('common:nav.shortcuts')}`}
              >
                <Keyboard aria-hidden />
                {t('common:nav.shortcuts')}
                <CommandShortcut>?</CommandShortcut>
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
