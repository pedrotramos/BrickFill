import { ChevronLeft, ChevronRight, Minus, Plus, Star, X } from 'lucide-react';
import { Button, Kbd } from '@databricks/appkit-ui/react';
import { useTranslation } from '../../i18n/react';
import type { GalleryImage, RejectDraft } from '../../lib/images';
import { ImageRejectPopover } from './ImageRejectPopover';
import { TOUCH_BUTTON } from './touch';

/**
 * What can be done with the image in focus, as visible buttons next to the keys (WCAG 2.5.7: every drag has a button).
 * A selected image can become the cover, move earlier or later, or leave the set; a candidate can join it. Anyone who may
 * not change images sees the buttons disabled and the reason.
 */
export function ImageActions({
  image,
  position,
  total,
  full,
  canAct,
  busy,
  rejectOpen,
  rejectError,
  onRejectOpenChange,
  onCover,
  onMove,
  onAdd,
  onRemove,
  onReject,
}: {
  image: GalleryImage;
  position: number | null;
  total: number;
  full: boolean;
  canAct: boolean;
  busy: boolean;
  rejectOpen: boolean;
  rejectError: string | null;
  onRejectOpenChange: (open: boolean) => void;
  onCover: () => void;
  onMove: (delta: -1 | 1) => void;
  onAdd: () => void;
  onRemove: () => void;
  onReject: (draft: RejectDraft) => void;
}) {
  const { t } = useTranslation();
  const selected = position !== null;
  const off = !canAct || busy;
  return (
    <div className="space-y-2" data-testid="image-actions">
      <div className="flex flex-wrap gap-2">
        {selected ? (
          <>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-cover"
              disabled={off || position === 1}
              size="sm"
              type="button"
              variant="outline"
              onClick={onCover}
            >
              <Star aria-hidden />
              {t('images:actions.cover')}
              <Kbd className="hidden md:inline-flex">P</Kbd>
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-earlier"
              disabled={off || position === 1}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => onMove(-1)}
            >
              <ChevronLeft aria-hidden />
              {t('images:actions.earlier')}
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-later"
              disabled={off || position === total}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => onMove(1)}
            >
              {t('images:actions.later')}
              <ChevronRight aria-hidden />
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-remove"
              disabled={off}
              size="sm"
              type="button"
              variant="outline"
              onClick={onRemove}
            >
              <Minus aria-hidden />
              {t('images:actions.remove')}
            </Button>
          </>
        ) : (
          <>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-add"
              disabled={off || !image.ready || full}
              size="sm"
              type="button"
              onClick={onAdd}
            >
              <Plus aria-hidden />
              {t('images:actions.add')}
            </Button>
            <Button
              className={TOUCH_BUTTON}
              data-testid="image-cover"
              disabled={off || !image.ready || full}
              size="sm"
              type="button"
              variant="outline"
              onClick={onCover}
            >
              <Star aria-hidden />
              {t('images:actions.cover')}
              <Kbd className="hidden md:inline-flex">P</Kbd>
            </Button>
          </>
        )}
        <ImageRejectPopover
          busy={busy}
          error={rejectError}
          open={rejectOpen}
          onOpenChange={onRejectOpenChange}
          onSubmit={onReject}
        >
          <Button
            className={TOUCH_BUTTON}
            data-testid="image-reject"
            disabled={!canAct}
            size="sm"
            type="button"
            variant="outline"
          >
            <X aria-hidden />
            {t('images:actions.reject')}
            <Kbd className="hidden md:inline-flex">X</Kbd>
          </Button>
        </ImageRejectPopover>
      </div>
      {!canAct ? <p className="text-xs text-muted-foreground">{t('images:confirm.needRole')}</p> : null}
      {!selected && full ? <p className="text-xs text-muted-foreground">{t('images:actions.full')}</p> : null}
    </div>
  );
}
