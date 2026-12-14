import { useState } from 'react';
import { Button, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@databricks/appkit-ui/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { EvidencePanel, type EvidencePanelProps } from './EvidencePanel';
import type { AttributeView } from './types';

export interface AttributeBottomSheetProps extends Omit<EvidencePanelProps, 'attribute' | 'header'> {
  attribute: AttributeView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  position?: { index: number; count: number };
  onPrevious?: () => void;
  onNext?: () => void;
}

/**
 * The evidence panel as a sheet, for screens below the workstation's two-pane width (and for the product page until
 * it moves to the workstation). ‹ › walk through the attributes without closing it.
 */
export function AttributeBottomSheet({
  attribute,
  open,
  onOpenChange,
  position,
  onPrevious,
  onNext,
  ...panel
}: AttributeBottomSheetProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  if (!attribute) return null;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 sm:max-w-2xl">
        <SheetHeader className="sr-only p-0">
          <SheetTitle>{attribute.name}</SheetTitle>
          <SheetDescription>{t('product:audit.description')}</SheetDescription>
        </SheetHeader>
        <EvidencePanel
          {...panel}
          onEditingChange={(next) => {
            setEditing(next);
            panel.onEditingChange?.(next);
          }}
          attribute={attribute}
          header={
            position && position.count > 1 ? (
              <div className="flex items-center gap-1 pr-8 text-xs text-muted-foreground">
                <Button
                  aria-label={t('product:audit.previous')}
                  className="size-11 sm:size-7"
                  disabled={!onPrevious || editing}
                  size="icon"
                  title={t('product:audit.previous')}
                  variant="ghost"
                  onClick={onPrevious}
                >
                  <ChevronLeft aria-hidden className="h-4 w-4" />
                </Button>
                <Button
                  aria-label={t('product:audit.next')}
                  className="size-11 sm:size-7"
                  disabled={!onNext || editing}
                  size="icon"
                  title={t('product:audit.next')}
                  variant="ghost"
                  onClick={onNext}
                >
                  <ChevronRight aria-hidden className="h-4 w-4" />
                </Button>
                <span className="ml-1 tabular-nums">
                  {t('product:audit.position', { index: position.index + 1, count: position.count })}
                </span>
              </div>
            ) : (
              <div className="pr-8" />
            )
          }
        />
      </SheetContent>
    </Sheet>
  );
}
