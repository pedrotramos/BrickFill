import { useEffect, useState, type ReactNode } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Spinner,
} from '@databricks/appkit-ui/react';
import {
  AlertCircle,
  Camera,
  CameraOff,
  Check,
  ExternalLink,
  Info,
  Pencil,
  PencilLine,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  UserCheck,
  X,
} from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import {
  type EditorialRules,
  buildSourceLadder,
  captureReasonKey,
  evidenceFileUrl,
  hostname,
} from '../../lib/evidence';
import { formatDate, formatPercent } from '../../lib/formatters';
import { issueMessage, issueTitle } from '../../lib/issues';
import {
  type ManualEvidenceDraft,
  classifyCriticality,
  draftProblem,
  emptyDraft,
  manualEvidenceFileUrl,
} from '../../lib/manual-evidence';
import { safeUrl } from '../../lib/safe-url';
import { ManualEvidenceForm } from '../ManualEvidenceForm';
import { ToneBadge } from '../StatusBadge';
import { CropViewer, EvidenceImage } from './CropViewer';
import { AttributeTags, EvidenceTag, TierBadge } from './EvidenceTags';
import { SourceLadder } from './SourceLadder';
import type { AttributeView } from './types';
import { ValueEditor } from './ValueEditor';

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export interface EvidencePanelProps {
  attribute: AttributeView;
  /** Mark the value as checked (A). Left out, the action is not offered. */
  onAccept?: () => void;
  /** The reviewer started editing (E); the panel opens its own editor. */
  onEdit?: () => void;
  /** Clear the value: nothing is published, the field stays empty and flagged (R). */
  onClear?: () => void;
  /** A decision is being saved: the actions wait. */
  busy?: boolean;
  /** Open straight into the editor (the row's Edit action). */
  editRequested?: boolean;
  /** An edit typed before a refused save or a reload: the editor opens with it. */
  keptEdit?: { value: string; reason: string } | null;
  /** The editor was closed with Cancel: what a refused save kept of it is dropped. */
  onCancelEdit?: () => void;
  /** These resolve to the error message to show, or null when they succeeded. */
  onSaveEdit?: (value: string, reason: string, evidence: ManualEvidenceDraft) => Promise<string | null>;
  onRemoveOverride?: () => Promise<string | null>;
  removingOverride?: boolean;
  onAddEvidence?: (draft: ManualEvidenceDraft) => Promise<string | null>;
  onRemoveEvidence?: (id: number) => Promise<string | null>;
  /** Live checks of editorial texts (banned terms, vocabulary, length), from the deployment's rules. */
  editorialRules?: EditorialRules;
  /** Capability: the server accepts a Standard edit with a justification instead of a source (default false). */
  justificationOnly?: boolean;
  /** Capability: the server accepts an Editorial edit without evidence (default false). */
  editorialWithoutEvidence?: boolean;
  /** Tells the host when the editor opens or closes (a sheet freezes ‹ › while a draft is open). */
  onEditingChange?: (editing: boolean) => void;
  /** Space above the content, e.g. for the sheet's close button. */
  header?: ReactNode;
}

/**
 * The evidence of one attribute: what the agent proposed and what is published, the checks it failed, the reference
 * capture with the matched value outlined, the source ladder, the reviewer's own evidence, and the edit with the proof
 * its criticality needs. Desktop pane of the workstation; `AttributeBottomSheet` wraps it on small screens.
 */
export function EvidencePanel(props: EvidencePanelProps) {
  // a new attribute starts from its own state, never from the previous one's draft
  return <PanelBody key={props.attribute.code} {...props} />;
}

function PanelBody({
  attribute,
  onAccept,
  onEdit,
  onClear,
  busy = false,
  editRequested,
  keptEdit,
  onCancelEdit,
  onSaveEdit,
  onRemoveOverride,
  removingOverride = false,
  onAddEvidence,
  onRemoveEvidence,
  editorialRules,
  justificationOnly = false,
  editorialWithoutEvidence = false,
  onEditingChange,
  header,
}: EvidencePanelProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(Boolean((editRequested || keptEdit) && onSaveEdit));
  const [draft, setDraft] = useState<ManualEvidenceDraft | null>(null);
  const [savingEvidence, setSavingEvidence] = useState(false);
  const [removingEvidence, setRemovingEvidence] = useState<number | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  /** The pinned footer the editor draws its Cancel / Save bar into (only while an edit is open). */
  const [barSlot, setBarSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    onEditingChange?.(editing);
    return () => onEditingChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report changes of `editing` only
  }, [editing]);

  useEffect(() => {
    if (editRequested && onSaveEdit) setEditing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new request opens the editor
  }, [editRequested]);

  const notFound = t('product:attributes.notFound');
  const criticality = classifyCriticality(attribute);
  const startEditing = () => {
    if (onSaveEdit) setEditing(true);
    onEdit?.();
  };
  const saveEdit: NonNullable<EvidencePanelProps['onSaveEdit']> = async (value, reason, evidence) => {
    const error = await onSaveEdit?.(value, reason, evidence);
    if (!error) setEditing(false);
    return error ?? null;
  };
  const saveEvidence = async () => {
    if (!draft || !onAddEvidence || draftProblem(draft)) return;
    setSavingEvidence(true);
    setEvidenceError(null);
    try {
      const error = await onAddEvidence(draft);
      setEvidenceError(error);
      if (!error) setDraft(null);
    } finally {
      setSavingEvidence(false);
    }
  };
  const removeEvidence = async (id: number) => {
    if (!onRemoveEvidence) return;
    setRemovingEvidence(id);
    setEvidenceError(null);
    try {
      setEvidenceError(await onRemoveEvidence(id));
    } finally {
      setRemovingEvidence(null);
    }
  };
  const restore = async () => {
    if (!onRemoveOverride) return;
    setRestoreError(null);
    const error = await onRemoveOverride();
    setRestoreError(error);
    if (!error) setRestoreOpen(false);
  };
  const reasonText = (source: Parameters<typeof captureReasonKey>[0]) => {
    const key = captureReasonKey(source);
    return key ? t(`product:audit.reason.${key}`) : '';
  };

  const reference = attribute.reference;
  const best = attribute.references[0];
  // an edited value is shown by the reviewer's own capture; so is an AI value no source could show
  const manualReference =
    attribute.override || !reference ? (attribute.manualEvidence.find((item) => item.screenshot_path) ?? null) : null;
  const ladder = buildSourceLadder(attribute.references, reference, {
    captureExpected: attribute.captureExpected,
    manualReference: Boolean(manualReference),
  });
  const referenceHref = reference ? safeUrl(reference.url) : null;
  const bestHost = best ? (hostname(best.url) ?? t('product:audit.externalReference')) : '';
  const canAct = !busy && !editing;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="evidence-panel">
      <div className={`space-y-3 border-b border-l-2 border-l-primary px-6 ${editing && onSaveEdit ? 'py-3' : 'py-6'}`}>
        {header}
        <h2 className="text-xl leading-7 font-semibold break-words">{attribute.name}</h2>
        <div className="flex flex-wrap items-center gap-1.5">
          <AttributeTags attribute={attribute} />
          {attribute.evidence !== 'none' ? <EvidenceTag attribute={attribute} /> : null}
          {criticality === 'CRITICAL' ? (
            <ToneBadge icon={ShieldCheck} tone="danger">
              {t('attributes:evidencePanel.criticality.CRITICAL')}
            </ToneBadge>
          ) : null}
          {attribute.override ? (
            <ToneBadge icon={PencilLine} tone="info">
              {t('product:audit.humanOverride')}
            </ToneBadge>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 scroll-py-4 overflow-y-auto" data-testid="evidence-scroll">
        <div className="space-y-8 p-6">
          {attribute.issues.length ? (
            <ul aria-label={t('product:audit.checks')} className="divide-y rounded-lg border">
              {attribute.issues.map((issue, index) => (
                <li className="flex gap-3 px-4 py-3" key={`${issue.issue_code}-${index}`}>
                  {issue.severity === 'ERROR' ? (
                    <AlertCircle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                  ) : (
                    <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  )}
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-medium">{issueTitle(issue.issue_code)}</p>
                    <p className="text-sm text-muted-foreground">{issueMessage(issue)}</p>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          <Section
            action={
              <div className="flex flex-wrap items-center gap-2">
                {onAccept ? (
                  <Button disabled={!canAct} size="sm" type="button" onClick={onAccept}>
                    <Check aria-hidden className="mr-1 h-3.5 w-3.5" />
                    {t('attributes:evidencePanel.accept')}
                  </Button>
                ) : null}
                {onSaveEdit || onEdit ? (
                  <Button disabled={!canAct} size="sm" type="button" variant="outline" onClick={startEditing}>
                    <Pencil aria-hidden className="mr-1 h-3.5 w-3.5" />
                    {t('product:audit.editValue')}
                  </Button>
                ) : null}
                {onClear ? (
                  <Button disabled={!canAct} size="sm" type="button" variant="ghost" onClick={onClear}>
                    <X aria-hidden className="mr-1 h-3.5 w-3.5" />
                    {t('attributes:evidencePanel.clear')}
                  </Button>
                ) : null}
              </div>
            }
            title={t('product:audit.value')}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1 rounded-lg border p-4">
                <p className="text-xs text-muted-foreground">
                  {attribute.candidateOnly ? t('product:audit.candidateFound') : t('product:audit.aiValue')}
                </p>
                <p
                  className={`text-base font-semibold break-words ${attribute.aiValue ? '' : 'text-muted-foreground'}`}
                >
                  {attribute.aiValue || notFound}
                </p>
                {attribute.aiValue ? (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('product:audit.confidence', { value: formatPercent(attribute.confidence) })}
                  </p>
                ) : null}
              </div>
              <div className={`space-y-1 rounded-lg p-4 ${attribute.override ? 'bg-info-soft/60' : 'border'}`}>
                <p className="text-xs text-muted-foreground">{t('product:audit.published')}</p>
                <p
                  className={`text-base font-semibold break-words ${attribute.effectiveValue ? '' : 'text-muted-foreground'}`}
                >
                  {attribute.effectiveValue || t('product:attributes.notPublished')}
                </p>
                {attribute.override ? (
                  <p className="text-xs text-muted-foreground">
                    {t('product:audit.editedBy', {
                      actor: attribute.override.created_by,
                      date: formatDate(attribute.override.created_at),
                    })}
                  </p>
                ) : null}
              </div>
            </div>

            {attribute.override && !editing ? (
              <div className="space-y-3 rounded-lg bg-muted/50 p-4">
                <p className="text-sm">
                  <span className="font-medium">{t('product:audit.reasonLabel')}</span> {attribute.override.reason}
                </p>
                <p className="text-xs leading-5 text-muted-foreground">{t('product:audit.overrideNote')}</p>
                {onRemoveOverride ? (
                  <AlertDialog
                    open={restoreOpen}
                    onOpenChange={(next) => {
                      setRestoreOpen(next);
                      if (next) setRestoreError(null);
                    }}
                  >
                    <AlertDialogTrigger asChild>
                      <Button className="bg-background" disabled={removingOverride} size="sm" variant="outline">
                        <RotateCcw aria-hidden className="mr-1 h-4 w-4" />
                        {t('product:audit.removeEdit')}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{t('product:audit.restoreDialog.title')}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {t('product:audit.restoreDialog.description', {
                            edited: attribute.override.value,
                            original: attribute.aiValue || notFound,
                          })}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      {restoreError ? (
                        <p className="text-sm text-destructive" role="alert">
                          {restoreError}
                        </p>
                      ) : null}
                      <AlertDialogFooter>
                        <AlertDialogCancel disabled={removingOverride}>{t('common:actions.cancel')}</AlertDialogCancel>
                        <AlertDialogAction asChild>
                          <Button
                            disabled={removingOverride}
                            variant="destructive"
                            onClick={(event) => {
                              event.preventDefault();
                              void restore();
                            }}
                          >
                            {removingOverride ? (
                              <Spinner className="mr-2" />
                            ) : (
                              <RotateCcw aria-hidden className="mr-1 h-4 w-4" />
                            )}
                            {removingOverride
                              ? t('product:audit.restoreDialog.restoring')
                              : t('product:audit.restoreDialog.confirm')}
                          </Button>
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                ) : null}
              </div>
            ) : null}

            {editing && onSaveEdit ? (
              <ValueEditor
                criticality={criticality}
                barSlot={barSlot}
                initialValue={keptEdit?.value ?? attribute.effectiveValue ?? attribute.aiValue ?? ''}
                pristineValue={attribute.effectiveValue ?? attribute.aiValue ?? ''}
                initialReason={keptEdit?.reason}
                editorialWithoutEvidence={editorialWithoutEvidence}
                justificationOnly={justificationOnly}
                rules={editorialRules}
                onCancel={() => {
                  onCancelEdit?.();
                  setEditing(false);
                }}
                onSave={saveEdit}
              />
            ) : null}
          </Section>

          {!editing ? (
            <>
              <Section title={t('product:audit.referenceCapture.title')}>
                {manualReference?.screenshot_path ? (
                  <figure className="overflow-hidden rounded-lg border">
                    <EvidenceImage
                      attributeName={attribute.name}
                      key={manualReference.screenshot_path}
                      kind="manual"
                      path={manualReference.screenshot_path}
                      url={manualEvidenceFileUrl}
                    />
                    <figcaption className="space-y-2 border-t p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <ToneBadge icon={UserCheck} tone="info">
                          {t('product:audit.manual.badge')}
                        </ToneBadge>
                        <span className="text-xs text-muted-foreground">
                          {manualReference.created_by} · {formatDate(manualReference.created_at)}
                        </span>
                      </div>
                      <p className="text-sm text-muted-foreground">
                        {attribute.override
                          ? t('product:audit.referenceCapture.manualForEdit')
                          : t('product:audit.referenceCapture.manualForAi')}
                      </p>
                    </figcaption>
                  </figure>
                ) : reference && (reference.crop_path || reference.screenshot_path) ? (
                  <figure className="overflow-hidden rounded-lg border">
                    <div className="p-3">
                      <CropViewer
                        attributeName={attribute.name}
                        key={`${reference.crop_path}|${reference.screenshot_path}`}
                        reference={reference}
                      />
                    </div>
                    <figcaption className="space-y-2 border-t p-4">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <TierBadge tier={reference.source_tier} />
                        <span className="text-xs text-muted-foreground">
                          {hostname(reference.url) ?? t('product:audit.externalReference')}
                        </span>
                      </div>
                      <p className="text-sm leading-6 font-medium">{reference.source_title || attribute.name}</p>
                      {best && best !== reference ? (
                        <p className="flex gap-2 text-xs leading-5 text-muted-foreground">
                          <Info aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          {t('product:audit.referenceCapture.fallback', { host: bestHost, reason: reasonText(best) })}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-x-1 gap-y-1 pt-1 text-xs text-muted-foreground">
                        {referenceHref ? (
                          <Button asChild className="-ml-2.5" size="sm" variant="ghost">
                            <a href={referenceHref} rel="noreferrer" target="_blank">
                              {t('product:audit.openPage')}
                              <ExternalLink aria-hidden className="ml-1 h-3.5 w-3.5" />
                            </a>
                          </Button>
                        ) : null}
                        {reference.screenshot_path ? (
                          <Button asChild size="sm" variant="ghost">
                            <a href={evidenceFileUrl(reference.screenshot_path)} rel="noreferrer" target="_blank">
                              {t('product:audit.openScreenshot')}
                              <ExternalLink aria-hidden className="ml-1 h-3.5 w-3.5" />
                            </a>
                          </Button>
                        ) : null}
                        {reference.captured_at ? (
                          <span className="ml-auto tabular-nums">
                            {t('product:audit.capturedAt', { date: formatDate(reference.captured_at) })}
                          </span>
                        ) : null}
                      </div>
                    </figcaption>
                  </figure>
                ) : attribute.references.length ? (
                  <div className="space-y-3 rounded-lg border border-dashed p-4">
                    <p className="flex items-center gap-2 text-sm font-medium">
                      <CameraOff aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                      {t('product:audit.referenceCapture.none')}
                    </p>
                    <p className="text-sm leading-6 text-muted-foreground">
                      {attribute.captureExpected && best
                        ? t('product:audit.referenceCapture.noneReason', { host: bestHost, reason: reasonText(best) })
                        : t('product:audit.referenceCapture.legacy')}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {onAddEvidence ? (
                        <Button size="sm" type="button" variant="outline" onClick={() => setDraft(draft ?? emptyDraft)}>
                          <Plus aria-hidden className="mr-1 h-4 w-4" />
                          {t('product:audit.referenceCapture.attach')}
                        </Button>
                      ) : null}
                      {best?.screenshot_path ? (
                        <Button asChild size="sm" variant="ghost">
                          <a href={evidenceFileUrl(best.screenshot_path)} rel="noreferrer" target="_blank">
                            {t('product:audit.referenceCapture.openPageCapture', { host: bestHost })}
                            <ExternalLink aria-hidden className="ml-1 h-3.5 w-3.5" />
                          </a>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <p className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
                    {t('product:audit.noUrls')}
                  </p>
                )}
              </Section>

              {ladder.length ? (
                <Section
                  action={<span className="text-xs text-muted-foreground tabular-nums">{ladder.length}</span>}
                  title={t('attributes:evidencePanel.ladder.title')}
                >
                  <p className="-mt-1 text-sm text-muted-foreground">
                    {t('attributes:evidencePanel.ladder.description')}
                  </p>
                  <SourceLadder steps={ladder} />
                </Section>
              ) : null}

              <Section
                action={
                  onAddEvidence && !draft ? (
                    <Button size="sm" type="button" variant="outline" onClick={() => setDraft(emptyDraft)}>
                      <Plus aria-hidden className="mr-1 h-4 w-4" />
                      {t('product:audit.manual.add')}
                    </Button>
                  ) : null
                }
                title={t('product:audit.manual.title')}
              >
                <p className="-mt-1 text-sm text-muted-foreground">
                  {attribute.override ? t('product:audit.manual.forEdit') : t('product:audit.manual.forAi')}
                </p>
                {attribute.manualEvidence.length ? (
                  <ul className="space-y-3">
                    {attribute.manualEvidence.map((item) => {
                      const sourceHref = safeUrl(item.source_url);
                      return (
                        <li className="overflow-hidden rounded-lg border" key={item.id}>
                          {item.screenshot_path && item !== manualReference ? (
                            <EvidenceImage
                              attributeName={attribute.name}
                              kind="manual"
                              path={item.screenshot_path}
                              url={manualEvidenceFileUrl}
                            />
                          ) : null}
                          <div
                            className={`space-y-2 p-4 ${item.screenshot_path && item !== manualReference ? 'border-t' : ''}`}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <ToneBadge icon={UserCheck} tone="info">
                                {t('product:audit.manual.badge')}
                              </ToneBadge>
                              {item === manualReference ? (
                                <ToneBadge icon={Camera} tone="success">
                                  {t('product:audit.sources.reference')}
                                </ToneBadge>
                              ) : null}
                              <span className="text-xs text-muted-foreground">
                                {item.created_by} · {formatDate(item.created_at)}
                              </span>
                            </div>
                            {item.excerpt ? (
                              <blockquote className="text-sm leading-6 text-foreground/80">“{item.excerpt}”</blockquote>
                            ) : null}
                            {item.note ? <p className="text-sm text-muted-foreground">{item.note}</p> : null}
                            <div className="flex flex-wrap gap-1 pt-1">
                              {sourceHref ? (
                                <Button asChild className="-ml-2.5" size="sm" variant="ghost">
                                  <a href={sourceHref} rel="noreferrer" target="_blank">
                                    {hostname(sourceHref) ?? t('product:audit.externalReference')}
                                    <ExternalLink aria-hidden className="ml-1 h-3.5 w-3.5" />
                                  </a>
                                </Button>
                              ) : null}
                              {onRemoveEvidence ? (
                                <Button
                                  className="hover:text-destructive"
                                  disabled={removingEvidence === item.id}
                                  size="sm"
                                  type="button"
                                  variant="ghost"
                                  onClick={() => void removeEvidence(item.id)}
                                >
                                  {removingEvidence === item.id ? (
                                    <Spinner className="mr-2" />
                                  ) : (
                                    <Trash2 aria-hidden className="mr-1 h-4 w-4" />
                                  )}
                                  {t('common:actions.remove')}
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : !draft ? (
                  <p className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
                    {t('product:audit.manual.none')}
                  </p>
                ) : null}
                {evidenceError ? (
                  <p className="text-sm text-destructive" role="alert">
                    {evidenceError}
                  </p>
                ) : null}
                {draft ? (
                  <div className="space-y-4 rounded-lg border p-4">
                    <ManualEvidenceForm value={draft} onChange={setDraft} />
                    <div className="flex justify-end gap-2 border-t pt-4">
                      <Button
                        disabled={savingEvidence}
                        size="sm"
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setDraft(null);
                          setEvidenceError(null);
                        }}
                      >
                        {t('common:actions.cancel')}
                      </Button>
                      <Button
                        disabled={savingEvidence || Boolean(draftProblem(draft))}
                        size="sm"
                        type="button"
                        onClick={() => void saveEvidence()}
                      >
                        {savingEvidence ? <Spinner className="mr-2" /> : null}
                        {t('product:audit.manual.save')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </Section>

              {attribute.observation || attribute.reasons.length ? (
                <Section title={t('product:audit.researchNote')}>
                  <div className="space-y-2 rounded-lg bg-muted/50 p-4">
                    {attribute.reasons.map((item) => (
                      <p className="text-sm leading-6" key={item}>
                        {item}
                      </p>
                    ))}
                    {attribute.observation && !attribute.reasons.includes(attribute.observation) ? (
                      <p className="text-sm leading-6 text-muted-foreground">{attribute.observation}</p>
                    ) : null}
                  </div>
                </Section>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      {/* the edit's Cancel / Save, outside the scrolling body so they stay in sight; empty (zero height) until an edit opens */}
      {editing && onSaveEdit ? <div className="shrink-0" ref={setBarSlot} /> : null}
    </div>
  );
}
