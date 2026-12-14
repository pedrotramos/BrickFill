import { useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
  Kbd,
  Label,
  Spinner,
  Textarea,
} from '@databricks/appkit-ui/react';
import { CircleAlert, CircleCheck, Save, ShieldCheck } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { type EditorialRules, editorialChecks } from '../../lib/evidence';
import {
  type Criticality,
  type ManualEvidenceDraft,
  draftStarted,
  editRequirement,
  emptyDraft,
  normalizeNumeric,
} from '../../lib/manual-evidence';
import { detectPlatform } from '../../lib/shortcuts';
import { ManualEvidenceForm } from '../ManualEvidenceForm';
import { ToneBadge } from '../StatusBadge';

/**
 * Editing one value with its evidence. The class tag and its rules appear only for a criticality the host supplied;
 * unknown criticality keeps today's rule (evidence required). Editorial texts get live checks; they drop the evidence
 * field only with `editorialWithoutEvidence`, and Standard takes a justification only with `justificationOnly`, both
 * set by the host when the server accepts them.
 *
 * Cancel and Save are not part of the form's scrolling body: they are drawn into `barSlot` (the pinned bar at the bottom
 * of the panel, `EditBar`), so the confirmation stays in sight however tall the form is. The bar says "Unsaved change"
 * and, while Save is off, why. Ctrl/Cmd+Enter saves and Esc cancels from any field or button of the editor.
 */
export function ValueEditor({
  criticality,
  initialValue,
  initialReason = '',
  onSave,
  onCancel,
  rules = {},
  justificationOnly = false,
  editorialWithoutEvidence = false,
  barSlot = null,
  pristineValue = initialValue,
}: {
  criticality: Criticality | null;
  initialValue: string;
  /** The value as it is published, to tell a changed form from an untouched one (a kept edit starts changed). */
  pristineValue?: string;
  /** Where the Cancel / Save bar is drawn (the panel's pinned footer); until it exists the bar is not drawn. */
  barSlot?: HTMLElement | null;
  /** The reason typed before a refused save or a reload. */
  initialReason?: string;
  /** Resolves to the error message to show, or null when saved. */
  onSave: (value: string, reason: string, evidence: ManualEvidenceDraft) => Promise<string | null>;
  onCancel: () => void;
  rules?: EditorialRules;
  justificationOnly?: boolean;
  editorialWithoutEvidence?: boolean;
}) {
  const { t } = useTranslation();
  const mac = detectPlatform() === 'mac';
  const [value, setValue] = useState(initialValue);
  const [reason, setReason] = useState(initialReason);
  const [justification, setJustification] = useState('');
  const [evidence, setEvidence] = useState<ManualEvidenceDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  /** What had focus when the question was asked: "Keep editing" gives it back, so typing goes on where it stopped. */
  const askedFrom = useRef<HTMLElement | null>(null);
  const requirement = editRequirement({
    criticality,
    value,
    reason,
    draft: evidence,
    justification,
    justificationOnly,
    editorialWithoutEvidence,
  });
  const evidenceField = !(criticality === 'EDITORIAL' && editorialWithoutEvidence);
  const checks = criticality === 'EDITORIAL' ? editorialChecks(value, rules) : [];
  const checksFailed = checks.some((check) => !check.ok);
  const canSave = requirement.canSave && !checksFailed && !saving;
  const dirty = value !== pristineValue || reason !== '' || justification !== '' || draftStarted(evidence);
  /** Why Save is off, in words (null when it is on): the status says it instead of a silently disabled button. */
  const blocker =
    canSave || saving ? null : requirement.canSave ? 'attributes:evidencePanel.save.fixChecks' : requirement.labelKey;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await onSave(
        criticality === 'CRITICAL' || criticality === 'STANDARD' ? normalizeNumeric(value.trim()) : value.trim(),
        reason.trim(),
        evidence
      );
      setError(failure);
    } finally {
      setSaving(false);
    }
  };

  /** Esc: nothing typed closes at once; a changed form asks, and keeps what was typed until the person says discard. */
  const requestClose = () => {
    if (saving) return;
    if (dirty) {
      askedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setConfirmingDiscard(true);
    } else onCancel();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // (not `defaultPrevented`: a sheet that stays open while an edit is open prevents the native Esc on purpose)
    if (event.nativeEvent.isComposing || confirmingDiscard) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      // the chord belongs to the edit while it is open, ready or not: it never reaches the Approve key
      event.preventDefault();
      event.stopPropagation();
      void save();
    }
  };

  const statusId = 'edit-bar-status';
  return (
    <div className="space-y-5 rounded-lg border p-4" data-criticality={criticality ?? 'UNKNOWN'} onKeyDown={onKeyDown}>
      {criticality ? (
        <div className="flex flex-wrap items-center gap-2">
          <ToneBadge
            icon={criticality === 'CRITICAL' ? ShieldCheck : undefined}
            tone={criticality === 'CRITICAL' ? 'danger' : 'quiet'}
          >
            {t(`attributes:evidencePanel.criticality.${criticality}`)}
          </ToneBadge>
          <span className="text-xs text-muted-foreground">
            {t(`attributes:evidencePanel.criticalityHint.${criticality}${evidenceField ? '' : 'NoEvidence'}`)}
          </span>
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="attribute-new-value">{t('product:attributes.edit.newValue')}</Label>
        {criticality === 'EDITORIAL' ? (
          <Textarea
            autoFocus
            id="attribute-new-value"
            rows={4}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        ) : (
          <Input autoFocus id="attribute-new-value" value={value} onChange={(event) => setValue(event.target.value)} />
        )}
        {checks.length ? (
          <ul aria-live="polite" className="space-y-1 text-xs" role="status">
            {checks.map((check) => (
              <li className="flex items-center gap-1.5" key={check.id}>
                {check.ok ? (
                  <CircleCheck aria-hidden className="h-3.5 w-3.5 text-success" />
                ) : (
                  <CircleAlert aria-hidden className="h-3.5 w-3.5 text-warning" />
                )}
                <span className={check.ok ? 'text-muted-foreground' : 'text-foreground'}>
                  {t(`attributes:evidencePanel.editorial.${check.id}${check.ok ? 'Ok' : 'Bad'}`, check.params)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="attribute-reason">{t('product:attributes.edit.reason')}</Label>
        <Textarea
          id="attribute-reason"
          placeholder={t('product:attributes.edit.reasonPlaceholder')}
          rows={2}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      {evidenceField ? (
        <div className="space-y-3 border-t pt-4">
          <h4 className="text-sm font-semibold">{t('product:evidenceForm.legend')}</h4>
          <ManualEvidenceForm
            description={t(
              criticality === 'STANDARD'
                ? 'attributes:evidencePanel.standardEvidence'
                : 'product:attributes.edit.evidenceRequired'
            )}
            value={evidence}
            onChange={setEvidence}
          />
          {criticality === 'STANDARD' && justificationOnly ? (
            <div className="space-y-1.5">
              <Label htmlFor="attribute-justification">{t('attributes:evidencePanel.justification')}</Label>
              <Input
                id="attribute-justification"
                value={justification}
                onChange={(event) => setJustification(event.target.value)}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      <p className="border-t pt-4 text-xs text-muted-foreground">{t('product:audit.editNote')}</p>
      {barSlot
        ? createPortal(
            <div
              aria-label={t('attributes:evidencePanel.editBar.region')}
              className="space-y-2 border-t bg-card px-6 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              data-testid="edit-bar"
              role="group"
            >
              {error ? (
                <p className="text-sm text-destructive" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p
                  aria-live="polite"
                  className="min-w-0 flex-1 basis-40 space-y-0.5 text-sm"
                  data-testid="edit-bar-status"
                  id={statusId}
                  role="status"
                >
                  {dirty ? (
                    <span className="flex items-center gap-1.5 font-medium text-foreground">
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                      {t('attributes:evidencePanel.editBar.unsaved')}
                    </span>
                  ) : null}
                  {blocker ? <span className="block text-muted-foreground">{t(blocker)}</span> : null}
                </p>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    className="touch-min"
                    data-testid="edit-cancel"
                    disabled={saving}
                    type="button"
                    variant="outline"
                    onClick={onCancel}
                  >
                    {t('common:actions.cancel')}
                  </Button>
                  <Button
                    aria-describedby={statusId}
                    aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}
                    className="touch-min"
                    data-testid="edit-save"
                    disabled={!canSave}
                    type="button"
                    onClick={() => void save()}
                  >
                    {saving ? <Spinner className="mr-2" /> : <Save aria-hidden className="mr-2 h-4 w-4" />}
                    {t('attributes:evidencePanel.save.ready')}
                    <Kbd className="ml-2 hidden bg-transparent text-primary-foreground ring-1 ring-inset ring-primary-foreground/40 lg:inline-flex">
                      {mac ? '⌘↵' : 'Ctrl ↵'}
                    </Kbd>
                  </Button>
                </div>
              </div>
            </div>,
            barSlot
          )
        : null}
      <AlertDialog open={confirmingDiscard} onOpenChange={setConfirmingDiscard}>
        <AlertDialogContent
          data-testid="discard-edit-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            askedFrom.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{t('attributes:evidencePanel.discard.title')}</AlertDialogTitle>
            <AlertDialogDescription>{t('attributes:evidencePanel.discard.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel autoFocus>{t('attributes:evidencePanel.discard.keep')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmingDiscard(false);
                onCancel();
              }}
            >
              {t('attributes:evidencePanel.discard.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
