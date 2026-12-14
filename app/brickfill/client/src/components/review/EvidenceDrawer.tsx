import { useState } from 'react';
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@databricks/appkit-ui/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { useReturnFocus } from '../../lib/return-focus';
import { EvidencePanel, type EvidencePanelProps } from '../evidence/EvidencePanel';
import type { AttributeView } from '../evidence/types';

/**
 * Evidence below 1024px (ui-spec §4.5.2): a bottom sheet at 85% height that swipes down to close, with ‹ › to walk
 * through the values without closing it. The same panel as the desktop pane, so nothing behaves differently.
 */
export function EvidenceDrawer({
  attribute,
  open,
  onOpenChange,
  position,
  onPrevious,
  onNext,
  ...panel
}: Omit<EvidencePanelProps, 'attribute' | 'header'> & {
  attribute: AttributeView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  position?: { index: number; count: number };
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const shown = open && attribute !== null;
  const returnFocus = useReturnFocus(shown);
  // autoFocus: vaul leaves focus on the opener by default, so Tab would walk the rows hidden behind the sheet
  return (
    // while an edit is open the sheet does not close by Esc, swipe or tap outside: Cancel (with its confirmation) does
    <Drawer autoFocus dismissible={!editing} open={shown} onOpenChange={onOpenChange}>
      <DrawerContent className="h-[85dvh] max-h-[85dvh]" data-testid="evidence-drawer" onCloseAutoFocus={returnFocus}>
        <DrawerHeader className="sr-only p-0">
          {/* the dialog's label only: the panel carries the attribute's one h2 (a second heading would be read twice) */}
          <DrawerTitle asChild>
            <span>{attribute?.name}</span>
          </DrawerTitle>
          <DrawerDescription>{t('review:evidence.description')}</DrawerDescription>
        </DrawerHeader>
        {attribute ? (
          <EvidencePanel
            {...panel}
            attribute={attribute}
            header={
              position && position.count > 1 ? (
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Button
                    aria-label={t('review:evidence.previous')}
                    className="touch-min size-8"
                    disabled={!onPrevious || editing}
                    size="icon"
                    variant="ghost"
                    onClick={onPrevious}
                  >
                    <ChevronLeft aria-hidden className="h-4 w-4" />
                  </Button>
                  <Button
                    aria-label={t('review:evidence.next')}
                    className="touch-min size-8"
                    disabled={!onNext || editing}
                    size="icon"
                    variant="ghost"
                    onClick={onNext}
                  >
                    <ChevronRight aria-hidden className="h-4 w-4" />
                  </Button>
                  <span className="ml-1 tabular-nums">
                    {t('review:evidence.position', { index: position.index + 1, count: position.count })}
                  </span>
                </div>
              ) : undefined
            }
            onEditingChange={(next) => {
              setEditing(next);
              panel.onEditingChange?.(next);
            }}
          />
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
