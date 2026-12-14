import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Kbd,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@databricks/appkit-ui/react';
import { AlertCircle, ArrowLeft, GitCompare, MousePointerClick, RefreshCw } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { ConflictDialog } from '../../components/ConflictDialog';
import { SampleBanner } from '../../components/batch/SampleBanner';
import { SampleDecisionBar } from '../../components/batch/SampleDecisionBar';
import { SampleProblem } from '../../components/batch/SampleProblem';
import { useBatchAccess } from '../../components/batch/use-batch-access';
import { useSampleMode } from '../../components/batch/use-sample-mode';
import { EvidencePanel } from '../../components/evidence/EvidencePanel';
import { EnrichProductButton } from '../../components/EnrichProductButton';
import { groupAttributes, moveSelection, nextToCheck, visibleOrder } from '../../components/review/attribute-groups';
import { ClearPopover } from '../../components/review/ClearPopover';
import { ServerNext } from '../../components/review/ServerNext';
import { AttributeList, type CollapsibleGroup } from '../../components/review/AttributeList';
import { DecisionBar } from '../../components/review/DecisionBar';
import { EditorialTexts } from '../../components/review/EditorialTexts';
import { EvidenceDrawer } from '../../components/review/EvidenceDrawer';
import { IdentityStrip } from '../../components/review/IdentityStrip';
import { PublishedCompare, ReopenedBanner } from '../../components/review/PublishedCompare';
import { QueueBar } from '../../components/review/QueueBar';
import { useElementHeight } from '../../components/review/use-element-height';
import { useMediaQuery } from '../../components/review/use-media-query';
import { useWorkstation } from '../../components/review/use-workstation';
import { parseBatchId } from '../../lib/batch';
import { sampleDrafts, scopeSampleDrafts } from '../../lib/sample-draft';
import { approveGate, blockerJump, type BlockerView } from '../../lib/decision';
import { useShortcuts } from '../../lib/shortcuts';
import { ImagesStep } from './ImagesStep';
import { ownsValueKeys, stepFromParams, withStep, type Step } from '../../components/review/workstation-step';

/**
 * The review workstation (ui-spec §4.5.2), one product at a time: identity strip, the Content and Images steps, the
 * values that need a person on the left and their evidence on the right, and the decision at the bottom. The page does
 * not scroll on desktop; the two panes do. Every action has a button and a key, and nothing advances by itself.
 */
export function WorkstationPage() {
  const { t } = useTranslation();
  const { ean = '' } = useParams();
  const work = useWorkstation(ean);
  // `?batch=<id>`: this product is being judged as part of a batch's sample (ui-spec §4.7). Only Pass and Defect, and
  // nothing here edits the product: a changed product leaves the batch.
  const [searchParams, setSearchParams] = useSearchParams();
  const batchId = parseBatchId(searchParams.get('batch'));
  // a product opened for a sample follows the person's access while it is open, as the batch page and the queue do:
  // the switch turned off (or the capability lost) ends sample mode at once, and turned on again it comes back
  const access = useBatchAccess({ enabled: batchId !== null });
  const sample = useSampleMode(batchId, ean, access.availability);
  // the defect being drafted belongs to this page: leaving it, or leaving sample mode, starts the next visit empty
  useEffect(() => scopeSampleDrafts(sampleDrafts, batchId), [batchId]);
  const sampling = sample.enabled && sample.mode === 'active';
  // while a batch address is being checked, or when it is not a sample, nothing here changes or decides the product
  const mayAct = work.capabilities.act && !sample.enabled;
  const wide = useMediaQuery('(min-width: 1024px)');
  // below 1024px the decision bar sticks to the bottom of the screen: whatever scrolls into view (a focused control, the
  // selected value) stops above it, not behind it (WCAG 2.4.11)
  const [barRef, barHeight] = useElementHeight<HTMLDivElement>();

  useEffect(() => {
    if (wide) return;
    const root = document.documentElement;
    root.style.scrollPaddingBottom = `calc(var(--sticky-bottom) + ${barHeight}px + 0.5rem)`;
    return () => {
      root.style.removeProperty('scroll-padding-bottom');
    };
  }, [wide, barHeight]);

  // the step is in the address (?step=images), so a link opens it and a reload keeps it
  const step = stepFromParams(searchParams);
  const setStep = (next: Step) => setSearchParams((current) => withStep(current, next), { replace: true });
  const [picked, setSelected] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Record<CollapsibleGroup, boolean>>({ checked: false, verified: false });
  const [editRequested, setEditRequested] = useState(false);
  /** A value is being edited: its bar owns Ctrl/Cmd+Enter, and Approve waits (DecisionBar). */
  const [editing, setEditing] = useState(false);
  const nextRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);

  const groups = useMemo(() => groupAttributes(work.rows, search), [work.rows, search]);
  const order = useMemo(() => visibleOrder(groups, expanded), [groups, expanded]);
  // the first value to check is selected until the person picks one (on a phone it only highlights; a tap opens the sheet)
  const selected =
    picked !== null && work.rows.some((row) => row.code === picked) ? picked : (groups.toCheck[0]?.code ?? null);
  const selectedView = work.views.find((view) => view.code === selected) ?? null;
  const names = useMemo(() => new Map(work.views.map((view) => [view.code, view.name])), [work.views]);
  const nameOf = (code: string) => names.get(code) ?? work.rows.find((row) => row.code === code)?.name ?? code;

  // after a decision the focus goes to "Next product", so Enter continues and nothing else moves
  useEffect(() => {
    if (work.result) nextRef.current?.focus();
  }, [work.result]);

  const select = (code: string | null) => {
    setSelected(code);
    setEditRequested(false);
  };
  const open = (code: string) => {
    select(code);
    if (!wide) setSheetOpen(true);
  };
  const jumpToAttribute = (code: string) => {
    const group = groups.checked.some((row) => row.code === code)
      ? 'checked'
      : groups.verified.some((row) => row.code === code)
        ? 'verified'
        : null;
    if (group) setExpanded((current) => ({ ...current, [group]: true }));
    setSearch('');
    setStep('content');
    open(code);
  };
  const jump = (blocker: BlockerView) => {
    const target = blockerJump(blocker);
    if (target.kind === 'attribute') jumpToAttribute(target.key);
    else if (target.kind === 'images') setStep('images');
    else {
      setStep('content');
      window.requestAnimationFrame(() =>
        document.getElementById('editorial-texts')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      );
    }
  };
  const blockerText = (blocker: BlockerView) =>
    t(blocker.messageKey, {
      ...blocker.params,
      attribute: typeof blocker.params.attribute === 'string' ? nameOf(blocker.params.attribute) : '',
    });

  const gate = approveGate({
    blockers: work.blockers.length,
    canDecide: work.capabilities.decide,
    busy: work.pending !== null,
    loaded: work.loaded && work.bundle !== null,
  });
  const decided = work.result !== null;
  const reopened = work.row?.workflow?.state === 'REOPENED';

  /** A: the value is checked, and the next one to check opens. */
  const acceptSelected = () => {
    if (!selected || decided || !work.capabilities.act) return;
    const following = nextToCheck(groups, selected);
    void work.accept(selected).then(() => following && select(following));
  };
  const approveOrExplain = () => {
    if (decided || editing) return;
    if (!gate.disabled) void work.approve();
    else document.querySelector<HTMLElement>('[data-testid^="blocker-"]')?.focus();
  };
  const walk = (delta: 1 | -1) => {
    if (decided || step !== 'content') return;
    const next = moveSelection(order, selected, delta);
    if (next) select(next);
  };

  // a sample product is only judged: the keys that change or decide it are not bound (A and R judge instead)
  const changing: Parameters<typeof useShortcuts>[1] = {
    // A, E and R act on the value in focus: only the Content step owns them (on Images, A confirms the images)
    ...(ownsValueKeys(step) ? { 'workstation.accept': acceptSelected } : {}),
    'workstation.edit': () => {
      if (!decided && step === 'content' && selectedView && work.capabilities.act) {
        if (!wide) setSheetOpen(true);
        setEditRequested(true);
      }
    },
    'workstation.clear': () => {
      if (ownsValueKeys(step) && !decided && !work.decidedElsewhere && selected && work.capabilities.act)
        work.clearing.start(selected);
    },
    'workstation.previousProduct': () => work.goTo(work.queue.previous),
    'workstation.nextProduct': () => void work.goNext(),
    'workstation.approve': approveOrExplain,
    'workstation.reject': () => {
      if (!decided && work.capabilities.decide && work.pending === null) work.rejecting.setOpen(true);
    },
  };
  useShortcuts('workstation', {
    'workstation.next': () => walk(1),
    'workstation.previous': () => walk(-1),
    'workstation.compare': () => work.compare.setOpen(!work.compare.open),
    'workstation.images': () => setStep('images'),
    'workstation.content': () => setStep('content'),
    ...(sample.enabled ? {} : changing),
  });

  /* ---- states of the whole page ---- */

  if (sample.enabled && sample.mode !== 'active' && sample.mode !== 'loading') {
    // an old, foreign, closed or failed batch address, or a product outside the sample: said plainly, nothing to judge
    return <SampleProblem ean={ean} sample={sample} state={sample.mode} />;
  }
  if (!work.loaded || (sample.enabled && sample.mode === 'loading') || (work.detailLoading && !work.product)) {
    return (
      <div className="space-y-3" data-testid="workstation-loading" role="status">
        <span className="sr-only">{t('review:loading')}</span>
        <Skeleton className="h-24" />
        <Skeleton className="h-10 w-56" />
        <div className="grid gap-3 lg:grid-cols-2">
          <Skeleton className="h-96" />
          <Skeleton className="hidden h-96 lg:block" />
        </div>
      </div>
    );
  }
  if (work.bundle && !work.bundle.runId && work.row && !work.loadError && !work.queryError) {
    // the product is in the catalog but has no result to review yet (never enriched)
    return (
      <Empty className="border" data-testid="workstation-not-enriched">
        <EmptyHeader>
          <EmptyTitle>{work.row.title || ean}</EmptyTitle>
          <EmptyDescription>{t('review:notEnriched.description')}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          <EnrichProductButton ean={ean} neverEnriched onFinished={work.refresh} />
          <Button asChild variant="outline">
            <Link to="/review">
              <ArrowLeft aria-hidden className="mr-2 h-4 w-4" />
              {t('review:backToQueue')}
            </Link>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }
  if (!work.product && !work.bundle?.runId) {
    const failed = work.loadError ?? work.queryError;
    return (
      <Empty className="border" data-testid="workstation-empty">
        <EmptyHeader>
          <EmptyTitle>{failed ? t('product:loadFailed.title') : t('product:notFound.title')}</EmptyTitle>
          <EmptyDescription>{failed ?? t('product:notFound.description')}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          {failed ? (
            <Button onClick={work.refresh}>
              <RefreshCw aria-hidden className="mr-2 h-4 w-4" />
              {t('common:actions.retry')}
            </Button>
          ) : null}
          <Button asChild variant="outline">
            <Link to="/review">
              <ArrowLeft aria-hidden className="mr-2 h-4 w-4" />
              {t('review:backToQueue')}
            </Link>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  const product = work.product;
  const title = product?.generated_title || product?.source_title || work.row?.title || '';
  const sheetIndex = selected ? order.indexOf(selected) : -1;
  const panel = selectedView
    ? {
        attribute: selectedView,
        // A, E and R are the keys of these buttons; a person who may not act sees no button
        onAccept: mayAct ? acceptSelected : undefined,
        onClear: mayAct ? () => work.clearing.start(selectedView.code) : undefined,
        busy: work.pending !== null || decided || work.decidedElsewhere !== null,
        editRequested,
        keptEdit: mayAct ? work.keptEdit(selectedView.code) : null,
        onCancelEdit: () => work.discardKeptEdit(selectedView.code),
        onSaveEdit: mayAct
          ? (value: string, reason: string, draft: Parameters<typeof work.saveOverride>[4]) =>
              work.saveOverride(selectedView.code, selectedView.name, value, reason, draft)
          : undefined,
        onRemoveOverride: selectedView.override && !sampling ? () => work.removeOverride(selectedView.code) : undefined,
        removingOverride: work.removingOverride === selectedView.code,
        onAddEvidence: sampling
          ? undefined
          : (draft: Parameters<typeof work.saveOverride>[4]) =>
              work.addEvidence(selectedView.code, selectedView.name, draft),
        onRemoveEvidence: sampling ? undefined : (id: number) => work.removeEvidence(selectedView.code, id),
        onEditingChange: (open: boolean) => {
          setEditing(open);
          if (!open) setEditRequested(false);
        },
      }
    : null;

  return (
    <div
      className="flex flex-col gap-3 lg:h-[calc(100dvh-3.5rem)] lg:min-h-[34rem]"
      data-ean={ean}
      data-testid="workstation"
    >
      {work.recapture.loading || work.recapture.error || work.recapture.recapture ? (
        <Alert>
          <AlertTitle>{t('product:recapture.title')}</AlertTitle>
          <AlertDescription>
            {work.recapture.loading
              ? t('product:recapture.loading')
              : (work.recapture.error ?? t('product:recapture.notice'))}
            {work.recapture.recapture && work.recapture.recapture.source_run_id !== product?.run_id
              ? ` ${t('product:recapture.olderRun')}`
              : ''}
          </AlertDescription>
        </Alert>
      ) : null}
      {work.loadError || work.queryError ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden className="h-4 w-4" />
          <AlertTitle>{t('product:unavailableData')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>{work.loadError ?? work.queryError}</span>
            <Button size="sm" variant="outline" onClick={work.refresh}>
              {t('common:actions.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {sampling ? <SampleBanner sample={sample} /> : null}

      <IdentityStrip
        aside={
          sampling ? null : (
            <QueueBar
              next={work.queue.next}
              previous={work.queue.previous}
              progress={work.queue.progress}
              onNext={() => void work.goNext()}
              onPrevious={() => work.goTo(work.queue.previous)}
            />
          )
        }
        actions={
          <>
            {reopened ? null : (
              <Button
                aria-keyshortcuts="C"
                aria-pressed={work.compare.open}
                className="touch-min"
                data-testid="compare-toggle"
                size="sm"
                variant={work.compare.open ? 'secondary' : 'outline'}
                onClick={() => work.compare.setOpen(!work.compare.open)}
              >
                <GitCompare aria-hidden className="mr-1.5 h-4 w-4" />
                {t('review:compare.action')}
                <Kbd className="ml-2 hidden xl:inline-flex">C</Kbd>
              </Button>
            )}
            {sampling ? null : (
              <EnrichProductButton ean={ean} neverEnriched={product?.status === 'PENDING'} onFinished={work.refresh} />
            )}
          </>
        }
        brand={product?.verified_brand || product?.source_brand || work.row?.brand || null}
        category={product?.category ?? work.row?.category ?? null}
        ean={ean}
        subcategory={product?.subcategory ?? work.row?.subcategory ?? null}
        thumbUrl={work.row?.thumbUrl ?? null}
        title={title}
        workflow={work.row?.workflow ?? null}
      />

      {reopened && work.row?.workflow ? (
        <ReopenedBanner
          comparing={work.compare.open}
          workflow={work.row.workflow}
          onCompare={() => work.compare.setOpen(!work.compare.open)}
        />
      ) : null}
      {work.compare.open ? (
        <PublishedCompare
          attributeName={nameOf}
          diff={work.compare.diff}
          error={work.compare.error}
          loading={work.compare.loading}
          onClose={() => work.compare.setOpen(false)}
        />
      ) : null}

      <Tabs
        className="flex min-h-0 flex-1 flex-col gap-3"
        value={step}
        onValueChange={(value) => setStep(value as Step)}
      >
        <div className="flex items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger data-testid="step-content" value="content">
              {t('review:step.content')}
            </TabsTrigger>
            <TabsTrigger data-testid="step-images" value="images">
              {t('review:step.images')}
            </TabsTrigger>
          </TabsList>
          <p className="hidden items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground md:flex">
            <Kbd>J</Kbd>
            <Kbd>K</Kbd>
            {t('review:hint.move')}
            {sampling ? null : (
              <>
                <Kbd>A</Kbd>
                {t('review:hint.accept')}
              </>
            )}
            <Kbd>?</Kbd>
            {t('review:hint.all')}
          </p>
        </div>

        <TabsContent
          className={`grid min-h-0 flex-1 gap-3 data-[state=inactive]:hidden ${
            panel ? 'lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]' : 'lg:grid-cols-[minmax(0,1fr)_17rem]'
          }`}
          value="content"
        >
          <section
            aria-label={t('review:attributes.title')}
            className="flex min-h-0 flex-col overflow-hidden rounded-lg border bg-card"
          >
            <AttributeList
              expanded={expanded}
              footer={
                <EditorialTexts
                  content={{
                    title: product?.generated_title ?? null,
                    shortDescription: product?.short_description ?? null,
                    metaDescription: product?.meta_description ?? null,
                    faq: (work.generated.faq ?? []).map(({ question, answer }) => ({ question, answer })),
                  }}
                  id="editorial-title"
                />
              }
              groups={groups}
              hasAttributes={work.rows.length > 0}
              loading={work.attributesLoading}
              order={order}
              search={search}
              selected={selected}
              onSearch={setSearch}
              onSelect={open}
              onToggle={(group) => setExpanded((current) => ({ ...current, [group]: !current[group] }))}
            />
          </section>
          <ClearPopover
            attributeName={work.clearing.state ? nameOf(work.clearing.state.code) : ''}
            busy={work.pending === 'clear'}
            error={work.clearing.state?.error ?? null}
            open={work.clearing.state !== null}
            text={work.clearing.state?.text ?? ''}
            onCancel={work.clearing.cancel}
            onSubmit={() => void work.clearing.submit()}
            onTextChange={work.clearing.setText}
          >
            <div
              aria-hidden
              className="pointer-events-none fixed top-1/3 left-1/2 size-0 lg:absolute lg:top-auto lg:right-8 lg:left-auto lg:bottom-1/2"
            />
          </ClearPopover>
          {wide ? (
            <section
              aria-label={t('review:evidence.title')}
              className="flex min-h-0 flex-col overflow-hidden rounded-lg border bg-card"
              data-testid="evidence-pane"
            >
              {panel ? (
                <EvidencePanel key={`${panel.attribute.code}:${work.panelEpoch}`} {...panel} />
              ) : (
                <div className="flex items-start gap-3 p-4 text-sm text-muted-foreground" data-testid="evidence-empty">
                  <MousePointerClick aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium text-foreground">{t('review:evidence.emptyTitle')}</p>
                    <p className="text-xs">{t('review:evidence.emptyDescription')}</p>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <EvidenceDrawer
              key={work.panelEpoch}
              {...(panel ?? { attribute: null })}
              attribute={panel?.attribute ?? null}
              open={sheetOpen}
              position={sheetIndex >= 0 ? { index: sheetIndex, count: order.length } : undefined}
              onNext={
                sheetIndex >= 0 && sheetIndex < order.length - 1 ? () => select(order[sheetIndex + 1]!) : undefined
              }
              onOpenChange={setSheetOpen}
              onPrevious={sheetIndex > 0 ? () => select(order[sheetIndex - 1]!) : undefined}
            />
          )}
        </TabsContent>

        <TabsContent className="min-h-0 flex-1 overflow-y-auto data-[state=inactive]:hidden" value="images">
          <div className="peer" data-testid="images-step">
            <ImagesStep readOnly={sample.enabled} />
          </div>
          <Empty className="hidden border peer-empty:flex" data-testid="images-placeholder">
            <EmptyHeader>
              <EmptyTitle>{t('review:images.title')}</EmptyTitle>
              <EmptyDescription>{t('review:images.description')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </TabsContent>
      </Tabs>

      {/* on small screens the decision stays at the bottom of the viewport (Fitts: the thumb), above the tab bar */}
      <div
        ref={barRef}
        className="sticky bottom-[var(--sticky-bottom)] z-20 -mx-4 bg-background/95 px-4 py-2 backdrop-blur md:-mx-8 md:px-8 lg:static lg:m-0 lg:bg-transparent lg:p-0 lg:backdrop-blur-none"
      >
        {sampling ? (
          <SampleDecisionBar sample={sample} />
        ) : (
          <DecisionBar
            approveRef={approveRef}
            blockerText={blockerText}
            blockers={work.blockers}
            busy={
              work.pending === 'approve' || work.pending === 'reject' || work.pending === 'undo' ? work.pending : null
            }
            error={work.actionError}
            editing={editing}
            gate={gate}
            nextRef={nextRef}
            reject={{
              open: work.rejecting.open,
              onOpenChange: work.rejecting.setOpen,
              draft: work.rejecting.draft,
              onDraftChange: work.rejecting.setDraft,
              onSubmit: () => void work.reject(),
              error: work.rejecting.error,
              disabled: !work.capabilities.decide || !work.bundle,
            }}
            result={work.result}
            skipDisabled={!work.queue.context || work.queue.progress === null}
            onApprove={approveOrExplain}
            onJump={jump}
            decidedNotice={
              work.decidedElsewhere
                ? {
                    text: t('review:decided.notice', { state: t(`workflow:state.${work.decidedElsewhere}`) }),
                    hasNext: work.queue.next !== null,
                  }
                : undefined
            }
            onNext={() => (work.decidedElsewhere ? void work.goNext() : work.goTo(work.result?.next?.ean ?? null))}
            onSkip={work.skip}
            onUndo={() => void work.undo()}
          />
        )}
      </div>

      {work.outsideQueue && !sampling ? (
        <ServerNext ean={ean} refreshToken={work.refreshToken} onNext={work.onServerNext} />
      ) : null}

      <ConflictDialog
        conflict={work.conflict?.info ?? null}
        onDismiss={work.resolveConflict.dismiss}
        onKeepMine={work.resolveConflict.keepMine}
        onTakeTheirs={work.resolveConflict.takeTheirs}
      />
    </div>
  );
}
