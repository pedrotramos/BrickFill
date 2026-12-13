import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertCircle, Check, ImageOff, Info, Loader2, Star } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { loadProductRow, type ProductRow } from '../../lib/review-queue';
import {
  addToSet,
  announce,
  cancelLift,
  drop,
  insertAt,
  lift as startLift,
  liftMove,
  makeCover,
  moveBy,
  removeFromSet,
  type Announcement,
  type Lift,
} from '../../lib/image-order';
import { galleryStatus, readableConflict, shelves, variantUrl, type GalleryImage } from '../../lib/images';
import { useShortcuts, useSingleKeysEnabled } from '../../lib/shortcuts';
import { ConflictDialog } from '../ConflictDialog';
import { useMediaQuery } from '../review/use-media-query';
import { ChoiceRows } from './ChoiceRows';
import { ConsistencyMeter } from './ConsistencyMeter';
import { ImageActions } from './ImageActions';
import { altText } from './alt-text';
import { FailedImages } from './FailedImages';
import { ImageDetails } from './ImageDetails';
import { treatmentText } from './treatment-text';
import { ImagePicture } from './ImagePicture';
import { ImageRestorePopover } from './ImageRejectPopover';
import { ImageTile } from './ImageTile';
import { ImageUpload } from './ImageUpload';
import { StorefrontPreview } from './StorefrontPreview';
import { useCanAct, useGallery } from './use-gallery';

type ViewMode = 'normalized' | 'original';
type ListKind = 'order' | 'candidates';
function GallerySkeleton() {
  const { t } = useTranslation();
  return (
    <div className="space-y-4" data-testid="images-loading" role="status">
      <span className="sr-only">{t('images:loading')}</span>
      <div className="grid gap-4 md:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Skeleton className="aspect-square w-full rounded-xl" />
        <div className="flex flex-wrap gap-2">
          {[0, 1, 2, 3, 4].map((index) => (
            <Skeleton className="aspect-square w-28 rounded-xl sm:w-32" key={index} />
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * The product photo tour (ui-spec §4.6): the set the system proposed, the images you can still add, and the cover. Every
 * move has three ways to be made, a drag, the keyboard and visible buttons, and every change is said out loud for screen
 * readers. Nothing is published from here: the set is saved, and "Confirm images" says you looked at it.
 */
export function ImageGallery({ ean, readOnly = false }: { ean: string; readOnly?: boolean }) {
  const { t, i18n } = useTranslation();
  const g = useGallery(ean);
  // a product opened in a batch's sample is only looked at: nothing here changes it
  const canAct = useCanAct() && !readOnly;
  const wide = useMediaQuery('(min-width: 768px)');
  const singleKeys = useSingleKeysEnabled();
  const [product, setProduct] = useState<ProductRow | null>(null);
  useEffect(() => {
    let alive = true;
    loadProductRow(ean)
      .then((row) => alive && setProduct(row))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [ean]);

  const [view, setView] = useState<ViewMode>('normalized');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [held, setHeld] = useState<{ lift: Lift; order: string[] } | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [live, setLive] = useState({ text: '', tick: 0 });
  const tiles = useRef(new Map<string, HTMLDivElement>());
  const pendingFocus = useRef<string | null>(null);
  const rejectedRef = useRef<HTMLDetailsElement>(null);
  // the list of rejected images exists only while it is open: a closed <details> still lays its buttons out
  const [rejectedToggled, setRejectedToggled] = useState<boolean | null>(null);

  const say = (announcement: Announcement) =>
    setLive((current) => ({ text: t(announcement.key, announcement.params), tick: current.tick + 1 }));

  const images = useMemo(() => g.gallery?.images ?? [], [g.gallery]);
  const byId = useMemo(() => new Map(images.map((image) => [image.id, image])), [images]);
  const max = g.gallery?.set.recommendedMax ?? 5;
  const order = held ? held.order : g.order.filter((id) => byId.has(id));
  // a picture that could not be processed can be neither picked nor ordered: it has its own card with what to do
  const failed = images.filter((image) => image.status === 'FAILED' && !image.rejected);
  const selected = order
    .map((id) => byId.get(id))
    .filter((image): image is GalleryImage => image !== undefined && image.status !== 'FAILED');
  const inOrder = new Set(order);
  const candidates = images.filter((image) => !image.rejected && image.status !== 'FAILED' && !inOrder.has(image.id));
  const rejected = shelves(images).rejected;
  const status = g.gallery ? galleryStatus(g.gallery) : null;
  // open by itself when every image was rejected (that is what there is to look at), otherwise as the person left it
  const rejectedOpen = rejectedToggled ?? status === 'allRejected';

  // the image in focus: the one last touched, else the cover, else the first candidate
  const fallbackId = order[0] ?? candidates[0]?.id ?? null;
  const focusId = activeId && byId.has(activeId) && !byId.get(activeId)!.rejected ? activeId : fallbackId;
  const active = focusId ? (byId.get(focusId) ?? null) : null;
  const position = active && inOrder.has(active.id) ? order.indexOf(active.id) + 1 : null;

  // after a move the tile is a different element: focus follows the image
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = null;
    tiles.current.get(id)?.focus();
  });

  /* ---- what a person can do, each with its sentence ---- */

  const commit = (next: string[], announcement: Announcement) => {
    g.commit(next);
    say(announcement);
  };
  const add = (id: string) => {
    if (order.length >= max) return say(announce({ kind: 'full', max }));
    const next = addToSet(order, id, max);
    commit(next, announce({ kind: 'added', position: next.indexOf(id) + 1, total: next.length }));
    pendingFocus.current = id;
  };
  const remove = (id: string) => {
    const next = removeFromSet(order, id);
    commit(next, announce({ kind: 'removed', total: next.length }));
    pendingFocus.current = id;
  };
  const cover = (id: string) => {
    if (order[0] === id) return say(announce({ kind: 'edge', edge: 'first' }));
    if (!inOrder.has(id) && order.length >= max) return say(announce({ kind: 'full', max }));
    const from = order.indexOf(id) + 1;
    commit(makeCover(order, id, max), announce({ kind: 'cover', from: from || 1 }));
    pendingFocus.current = id;
  };
  const move = (id: string, delta: -1 | 1) => {
    const index = order.indexOf(id);
    const next = moveBy(order, id, delta);
    if (index < 0) return;
    if (next[index] === id) return say(announce({ kind: 'edge', edge: delta < 0 ? 'first' : 'last' }));
    commit(next, announce({ kind: 'moved', from: index + 1, to: next.indexOf(id) + 1, total: next.length }));
    pendingFocus.current = id;
  };
  const toggleLift = (id: string) => {
    if (held) {
      const result = drop(held.order, held.lift);
      setHeld(null);
      if (result.from !== result.to) g.commit(result.order);
      say(announce({ kind: 'dropped', from: result.from, to: result.to, total: result.order.length }));
    } else {
      const next = startLift(order, id);
      if (!next) return;
      setHeld({ lift: next, order: [...order] });
      say(announce({ kind: 'lifted', position: next.from + 1, total: order.length }));
    }
    pendingFocus.current = id;
  };
  const liftStep = (delta: -1 | 1) => {
    if (!held) return;
    const next = liftMove(held.order, held.lift, delta);
    const index = held.order.indexOf(held.lift.id);
    if (next[index] === held.lift.id) return say(announce({ kind: 'edge', edge: delta < 0 ? 'first' : 'last' }));
    setHeld({ ...held, order: next });
    say(announce({ kind: 'moved', from: held.lift.from + 1, to: next.indexOf(held.lift.id) + 1, total: next.length }));
    pendingFocus.current = held.lift.id;
  };
  const cancel = () => {
    if (!held) return;
    const back = cancelLift(held.lift);
    setHeld(null);
    say(announce({ kind: 'cancelled', position: held.lift.from + 1, total: back.length }));
    pendingFocus.current = held.lift.id;
  };
  const reject = async (draft: Parameters<typeof g.reject>[1]) => {
    if (!active) return;
    const id = active.id;
    if (await g.reject(id, draft)) {
      setRejectOpen(false);
      say(announce({ kind: 'rejected', total: Math.max(0, order.length - (inOrder.has(id) ? 1 : 0)) }));
    }
  };
  const restore = async (id: string, reason: string) => {
    if (await g.restore(id, reason)) say(announce({ kind: 'restored' }));
  };
  const flip = () => setView((current) => (current === 'normalized' ? 'original' : 'normalized'));
  const confirmNow = () => {
    if (canAct && selected.length > 0 && !g.draftBlocked && !g.saving && g.gallery) void g.confirm();
  };

  // the same keys when focus is not on a tile (a button, the pane): they act on the image in focus
  useShortcuts('gallery', {
    'gallery.cover': () => active && canAct && cover(active.id),
    'gallery.earlier': () => active && canAct && position !== null && move(active.id, -1),
    'gallery.later': () => active && canAct && position !== null && move(active.id, 1),
    'gallery.reject': () => active && canAct && setRejectOpen(true),
    'gallery.original': flip,
    // the workstation gives A up on this step (it owns A, E and R only on Content), so the registry routes it here
    'gallery.confirm': confirmNow,
  });

  /* ---- tiles: roving focus, keys and drag ---- */

  const listIds = (kind: ListKind) => (kind === 'order' ? order : candidates.map((image) => image.id));
  const focusAt = (kind: ListKind, index: number) => {
    const ids = listIds(kind);
    const id = ids[Math.max(0, Math.min(ids.length - 1, index))];
    if (id) tiles.current.get(id)?.focus();
  };
  const onTileKey = (event: KeyboardEvent<HTMLDivElement>, image: GalleryImage, kind: ListKind) => {
    if (event.ctrlKey || event.metaKey) return;
    const consume = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const index = listIds(kind).indexOf(image.id);
    const key = event.key;
    if (event.altKey) {
      if ((key === 'ArrowLeft' || key === 'ArrowRight') && kind === 'order' && !held && canAct) {
        consume();
        move(image.id, key === 'ArrowLeft' ? -1 : 1);
      }
      return;
    }
    const lowered = key.length === 1 ? key.toLowerCase() : key;
    switch (lowered) {
      case 'ArrowRight':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowUp': {
        consume();
        const delta = lowered === 'ArrowRight' || lowered === 'ArrowDown' ? 1 : -1;
        if (held && kind === 'order') liftStep(delta);
        else focusAt(kind, index + delta);
        return;
      }
      case 'Home':
      case 'End':
        consume();
        if (!held) focusAt(kind, lowered === 'Home' ? 0 : Infinity);
        return;
      case ' ':
      case 'Enter':
        consume();
        if (!canAct) return;
        if (kind === 'order') toggleLift(image.id);
        else if (image.ready) add(image.id);
        return;
      case 'Escape':
        if (held) {
          consume();
          cancel();
        }
        return;
      case 'Delete':
      case 'Backspace':
        if (kind === 'order' && !held && canAct) {
          consume();
          remove(image.id);
        }
        return;
      case 'p':
        if (singleKeys && canAct && !held) {
          consume();
          cover(image.id);
        }
        return;
      case 'x':
        if (singleKeys && canAct && !held) {
          consume();
          setActiveId(image.id);
          setRejectOpen(true);
        }
        return;
      case 'o':
        if (singleKeys) {
          consume();
          flip();
        }
        return;
    }
  };

  const dragProps = (image: GalleryImage) => ({
    onDragStart: (event: DragEvent<HTMLDivElement>) => {
      if (!canAct || !image.ready) return event.preventDefault();
      event.dataTransfer.setData('text/plain', image.id);
      event.dataTransfer.effectAllowed = 'move';
      setDragId(image.id);
      setActiveId(image.id);
    },
    onDragEnd: () => {
      setDragId(null);
      setDropIndex(null);
    },
  });
  const dropOrder = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const id = dragId;
    const index = dropIndex ?? order.length;
    setDragId(null);
    setDropIndex(null);
    if (!id || !canAct) return;
    const from = order.indexOf(id);
    const next = insertAt(order, id, from >= 0 && from < index ? index - 1 : index, max);
    if (next.join() === order.join()) return;
    commit(
      next,
      from >= 0
        ? announce({ kind: 'moved', from: from + 1, to: next.indexOf(id) + 1, total: next.length })
        : announce({ kind: 'added', position: next.indexOf(id) + 1, total: next.length })
    );
  };
  const dropCandidates = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const id = dragId;
    setDragId(null);
    setDropIndex(null);
    if (id && canAct && inOrder.has(id)) remove(id);
  };
  const overOrder = (event: DragEvent<HTMLElement>) => {
    if (!dragId) return;
    event.preventDefault();
    const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-order-index]');
    if (!tile) return setDropIndex(order.length);
    const box = tile.getBoundingClientRect();
    const index = Number(tile.dataset.orderIndex);
    setDropIndex(event.clientX > box.left + box.width / 2 ? index + 1 : index);
  };

  const renderTile = (image: GalleryImage, kind: ListKind, index: number) => {
    const ids = listIds(kind);
    const tabbableId = focusId && ids.includes(focusId) ? focusId : ids[0];
    return (
      <ImageTile
        active={image.id === focusId}
        draggable={canAct}
        dropBefore={kind === 'order' && dragId !== null && dropIndex === index}
        ean={ean}
        image={image}
        key={image.id}
        orderIndex={kind === 'order' ? index : undefined}
        lifted={held?.lift.id === image.id}
        position={kind === 'order' ? index + 1 : null}
        tabbable={image.id === tabbableId}
        tileRef={(node) => {
          if (node) tiles.current.set(image.id, node);
          else tiles.current.delete(image.id);
        }}
        total={order.length}
        onActivate={() => setActiveId(image.id)}
        onKeyDown={(event) => onTileKey(event, image, kind)}
        {...dragProps(image)}
      />
    );
  };

  /* ---- pieces of the page ---- */

  const title = product?.title || ean;
  const recommended =
    g.gallery && g.gallery.set.recommendedMin < g.gallery.set.recommendedMax
      ? t('images:summary.recommended', { min: g.gallery.set.recommendedMin, max: g.gallery.set.recommendedMax })
      : t('images:summary.recommendedOne', { max });
  const missing = g.gallery ? Math.max(0, g.gallery.set.recommendedMin - selected.length) : 0;
  const confirmed = g.gallery?.set.confirmed === true && !g.saving && !g.draftBlocked;
  const confirmBlocked = !canAct || selected.length === 0 || g.draftBlocked;

  const saveState = g.saving ? (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
      <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
      {t('images:save.saving')}
    </span>
  ) : g.draftBlocked ? (
    <span className="text-xs text-warning" data-testid="images-draft" role="status">
      {t('images:save.failed')}
    </span>
  ) : null;

  if (g.loadError) {
    return (
      <Alert data-testid="images-error" variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('images:state.errorTitle')}</AlertTitle>
        <AlertDescription>
          <p>{g.loadError}</p>
          <Button className="mt-2" size="sm" variant="outline" onClick={() => void g.reload()}>
            {t('images:state.retry')}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!g.gallery) return <GallerySkeleton />;

  const reasonName = (code: string | null) => {
    const key = `images:reason.${code ?? 'AGENT_REJECTED'}`;
    return i18n.exists(key) ? t(key) : (code ?? t('images:reason.AGENT_REJECTED'));
  };
  const processingCount = images.filter((image) => image.status !== 'PROCESSING').length;
  const empty = status === 'empty';
  const allRejected = status === 'allRejected';
  const breakdown = Object.entries(
    rejected.reduce<Record<string, number>>((all, image) => {
      const reason = reasonName(image.rejectReason);
      all[reason] = (all[reason] ?? 0) + 1;
      return all;
    }, {})
  )
    .map(([reason, count]) => t('images:state.breakdownItem', { count, reason: reason.toLowerCase() }))
    .join(', ');

  const picture = active
    ? view === 'original' && canAct
      ? variantUrl(ean, active.id, 'original')
      : variantUrl(ean, active.id, 'preview')
    : null;
  const viewChoices = canAct
    ? [
        { value: 'normalized' as const, label: t('images:view.normalized'), testId: 'view-normalized' },
        { value: 'original' as const, label: t('images:view.original'), testId: 'view-original' },
      ]
    : [];

  const upload = <ImageUpload canAct={canAct} compact={!wide} onUpload={g.upload} />;

  const actions =
    active && canAct !== undefined ? (
      <ImageActions
        busy={g.busy}
        canAct={canAct}
        full={order.length >= max}
        image={active}
        position={position}
        rejectError={g.actionError}
        rejectOpen={rejectOpen}
        total={order.length}
        onAdd={() => add(active.id)}
        onCover={() => cover(active.id)}
        onMove={(delta) => move(active.id, delta)}
        onReject={(draft) => void reject(draft)}
        onRejectOpenChange={setRejectOpen}
        onRemove={() => remove(active.id)}
      />
    ) : null;
  const details = (
    <ImageDetails
      busy={g.busy}
      canAct={canAct}
      image={active}
      onRights={(state) => active && void g.rights(active.id, state)}
    />
  );

  return (
    <section aria-label={t('images:title')} className="space-y-4 pb-4" data-testid="images-gallery">
      {/* the page says out loud what a move did (polite, so it never interrupts) */}
      <p aria-live="polite" className="sr-only" data-testid="images-live" role="status">
        {live.text}
        {live.tick % 2 ? '​' : ''}
      </p>

      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold">{t('images:title')}</h2>
          <p className="text-sm text-muted-foreground" data-testid="images-summary">
            {t('images:summary.candidates', { count: images.length })} ·{' '}
            {t('images:summary.selected', { count: selected.length })} ({recommended})
          </p>
          {missing > 0 && selected.length > 0 ? (
            <p className="text-xs text-warning" data-testid="images-missing">
              {t('images:summary.belowMin', { count: missing })}
            </p>
          ) : null}
        </div>
        <ConsistencyMeter score={g.gallery.set.consistencyScore} selected={selected} />
        <div className="flex flex-wrap items-center gap-3">
          {saveState}
          <Button
            aria-disabled={confirmBlocked}
            data-testid="images-confirm"
            disabled={confirmBlocked && !confirmed}
            title={
              !canAct ? t('images:confirm.needRole') : selected.length === 0 ? t('images:confirm.needOne') : undefined
            }
            variant={confirmed ? 'outline' : 'default'}
            onClick={confirmNow}
          >
            {confirmed ? <Check aria-hidden /> : null}
            {g.saving
              ? t('images:confirm.confirming')
              : confirmed
                ? t('images:confirm.done')
                : t('images:confirm.action')}
          </Button>
        </div>
      </header>

      {g.draftBlocked ? (
        <Alert data-testid="images-draft-banner" role="status">
          <Info className="h-4 w-4" />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            {t('images:save.draft')}
            <Button size="sm" variant="outline" onClick={g.reviewConflict}>
              {t('images:save.review')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {g.saveError ? (
        <Alert data-testid="images-save-error" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            {g.saveError}
            <Button size="sm" variant="outline" onClick={g.retrySave}>
              {t('images:save.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {g.actionError && !rejectOpen ? (
        <Alert data-testid="images-action-error" variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{g.actionError}</AlertDescription>
        </Alert>
      ) : null}
      {g.slow && status === 'processing' ? (
        <Alert data-testid="images-slow">
          <Info className="h-4 w-4" />
          <AlertDescription className="flex flex-wrap items-center gap-3">
            {t('images:state.slow')}
            <Button size="sm" variant="outline" onClick={() => void g.reload()}>
              {t('images:state.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {status === 'processing' ? (
        <Alert data-testid="images-processing" role="status">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" />
          <AlertDescription>
            {images.length
              ? t('images:state.processingCount', { ready: processingCount, total: images.length })
              : t('images:state.processing')}
          </AlertDescription>
        </Alert>
      ) : null}

      {empty || allRejected ? (
        <Empty className="border" data-testid={empty ? 'images-empty' : 'images-all-rejected'}>
          <EmptyHeader>
            <EmptyTitle>
              {empty ? t('images:state.emptyTitle') : t('images:state.allRejectedTitle', { count: rejected.length })}
            </EmptyTitle>
            <EmptyDescription>
              {empty ? t('images:state.emptyDescription') : t('images:state.allRejectedDescription', { breakdown })}
              {empty
                ? ` ${g.gallery.set.required ? t('images:state.emptyRequired') : t('images:state.emptyOptional')}`
                : ''}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="w-full max-w-md">
            {allRejected ? (
              <Button
                data-testid="images-review-rejected"
                variant="outline"
                onClick={() => {
                  setRejectedToggled(true);
                  window.requestAnimationFrame(() => {
                    const details = rejectedRef.current;
                    details?.scrollIntoView({ block: 'center' });
                    details?.querySelector('summary')?.focus();
                  });
                }}
              >
                {t('images:state.reviewRejected')}
              </Button>
            ) : null}
            {upload}
          </EmptyContent>
        </Empty>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
            {/* cover and large picture */}
            <div className="space-y-2" data-testid="images-cover-pane">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t('images:cover.title')}</h3>
                {viewChoices.length ? (
                  <ChoiceRows
                    choices={viewChoices}
                    label={t('images:view.label')}
                    layout="segments"
                    value={view}
                    onChange={setView}
                  />
                ) : null}
              </div>
              <div
                className="relative aspect-square w-full overflow-hidden rounded-xl border bg-white"
                data-testid="cover-picture"
              >
                {active && picture ? (
                  <ImagePicture
                    eager
                    fit="contain"
                    alt={altText(t, (key) => i18n.exists(key), {
                      title,
                      role: typeof active.checks.angle.value === 'string' ? active.checks.angle.value : null,
                      position,
                    })}
                    key={`${active.id}-${view}`}
                    retry
                    size={view === 'original' ? 1600 : 1000}
                    src={picture}
                  />
                ) : (
                  <span className="flex size-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
                    <ImageOff aria-hidden className="size-6" />
                    {t('images:cover.none')}
                  </span>
                )}
                {active ? (
                  <span
                    className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-full bg-foreground/85 px-2.5 py-1 text-xs font-semibold text-background"
                    data-testid="cover-tag"
                  >
                    {position === 1 ? <Star aria-hidden className="size-3 fill-current" /> : null}
                    {position === 1
                      ? t('images:cover.tag')
                      : position !== null
                        ? t('images:tile.label', { position })
                        : t('images:cover.notPicked')}
                  </span>
                ) : null}
              </div>
              {active ? (
                <p className="text-xs text-muted-foreground" data-testid="cover-facts">
                  {active.normalized && view === 'normalized'
                    ? t('images:cover.facts', {
                        size: `${active.normalized.width}×${active.normalized.height}`,
                        treatment: treatmentText(active, t),
                      })
                    : active.original.width && active.original.height
                      ? `${active.original.width}×${active.original.height}`
                      : ''}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground" data-testid="view-claim">
                {view === 'normalized' ? t('images:view.claimNormalized') : t('images:view.claimOriginal')}
              </p>
            </div>

            {/* the two shelves */}
            <div className="min-w-0 space-y-4">
              <div className="space-y-2" data-testid="images-order">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold" id="images-order-title">
                    {t('images:order.title')}
                  </h3>
                  <p className="text-xs text-muted-foreground" id="images-order-hint">
                    {t('images:order.hint')}
                  </p>
                </div>
                <div
                  className={`rounded-xl border bg-muted/30 p-2 ${dragId ? 'ring-2 ring-primary/30' : ''}`}
                  onDragOver={overOrder}
                  onDrop={dropOrder}
                >
                  {selected.length ? (
                    <div
                      aria-describedby="images-order-hint"
                      aria-labelledby="images-order-title"
                      aria-orientation="horizontal"
                      className={`gap-2 p-1 ${wide ? 'flex flex-wrap' : 'flex snap-x snap-mandatory overflow-x-auto'}`}
                      data-testid="images-order-list"
                      role="listbox"
                    >
                      {selected.map((image, index) => renderTile(image, 'order', index))}
                      {dragId && dropIndex === order.length ? (
                        <span aria-hidden className="w-1 shrink-0 self-stretch rounded-full bg-primary" />
                      ) : null}
                    </div>
                  ) : (
                    <p className="p-4 text-center text-sm text-muted-foreground" data-testid="images-order-empty">
                      {t('images:order.empty')}
                    </p>
                  )}
                </div>
                {!wide && active ? actions : null}
              </div>

              <div className="space-y-2" data-testid="images-candidates">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold" id="images-candidates-title">
                    {t('images:candidates.title')}{' '}
                    <span className="text-muted-foreground tabular-nums">{candidates.length}</span>
                  </h3>
                  <p className="text-xs text-muted-foreground" id="images-candidates-hint">
                    {t('images:candidates.hint')}
                  </p>
                </div>
                <div
                  className="rounded-xl border p-2"
                  onDragOver={(event) => dragId && inOrder.has(dragId) && event.preventDefault()}
                  onDrop={dropCandidates}
                >
                  {candidates.length ? (
                    <div
                      aria-describedby="images-candidates-hint"
                      aria-labelledby="images-candidates-title"
                      aria-orientation="horizontal"
                      className={`gap-2 p-1 ${wide ? 'flex flex-wrap' : 'flex snap-x overflow-x-auto'}`}
                      data-testid="images-candidates-list"
                      role="listbox"
                    >
                      {candidates.map((image, index) => renderTile(image, 'candidates', index))}
                    </div>
                  ) : (
                    <p className="p-4 text-center text-sm text-muted-foreground">{t('images:candidates.empty')}</p>
                  )}
                </div>
                {upload}
              </div>
              <FailedImages images={failed} onRetry={() => void g.reload()} />
            </div>
          </div>

          {/* details of the image in focus: beside the page on a desktop, in a sheet on a phone */}
          {wide ? (
            <section
              aria-label={t('images:details.title')}
              className="space-y-4 rounded-xl border bg-card p-4"
              data-testid="images-details"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">{t('images:details.title')}</h3>
              </div>
              {actions}
              {details}
            </section>
          ) : (
            <>
              <Button
                className="w-full"
                data-testid="images-details-open"
                variant="outline"
                onClick={() => setDetailsOpen(true)}
              >
                {t('images:details.open')}
              </Button>
              <Drawer autoFocus open={detailsOpen} onOpenChange={setDetailsOpen}>
                <DrawerContent data-testid="images-details">
                  <DrawerHeader>
                    <DrawerTitle>{t('images:details.title')}</DrawerTitle>
                    <DrawerDescription className="sr-only">{t('images:details.none')}</DrawerDescription>
                  </DrawerHeader>
                  <div className="max-h-[70vh] space-y-4 overflow-y-auto p-4 pt-0">{details}</div>
                </DrawerContent>
              </Drawer>
            </>
          )}

          <StorefrontPreview
            brand={product?.brand ?? ''}
            category={product?.category ?? null}
            ean={ean}
            selected={selected}
            title={title}
          />
        </>
      )}

      {rejected.length ? (
        <details
          className="group rounded-xl border bg-card"
          data-testid="images-rejected"
          open={rejectedOpen}
          ref={rejectedRef}
          onToggle={(event) => setRejectedToggled(event.currentTarget.open)}
        >
          <summary
            className={`flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-xl px-4 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring`}
          >
            {t('images:rejected.titleCount', { count: rejected.length })}
          </summary>
          {rejectedOpen ? (
            <ul className="divide-y border-t">
              {rejected.map((image) => (
                <li
                  className="flex flex-wrap items-center gap-3 p-3"
                  data-testid={`rejected-${image.id}`}
                  key={image.id}
                >
                  <div className="size-14 shrink-0 overflow-hidden rounded-lg border bg-white">
                    <ImagePicture size={112} src={variantUrl(ean, image.id, 'thumb')} />
                  </div>
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="text-sm font-medium">
                      {image.rejectedByAgent
                        ? t('images:rejected.byAgent', { reason: reasonName(image.rejectReason) })
                        : t('images:rejected.byPerson', {
                            by: image.rejectedBy ?? '—',
                            reason: reasonName(image.rejectReason),
                          })}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {image.source.host ?? t('images:source.uploaded')}
                    </p>
                  </div>
                  {canAct ? (
                    <ImageRestorePopover
                      busy={g.busy}
                      error={g.actionError}
                      testId={`restore-${image.id}`}
                      onSubmit={(reason) => void restore(image.id, reason)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}

      <ConflictDialog
        conflict={g.conflict ? readableConflict(g.conflict, t('images:order.title'), t('images:order.empty')) : null}
        onDismiss={g.dismissConflict}
        onKeepMine={() => void g.keepMine()}
        onTakeTheirs={g.takeTheirs}
      />
    </section>
  );
}
