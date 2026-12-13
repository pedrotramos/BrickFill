import { useState } from 'react';
import { Button, Input, Label, Spinner, Textarea } from '@databricks/appkit-ui/react';
import { CircleAlert, CircleCheck, Save, ShieldCheck } from 'lucide-react';
import { useTranslation } from '../../i18n/react';
import { type EditorialRules, editorialChecks } from '../../lib/evidence';
import {
  type Criticality,
  type ManualEvidenceDraft,
  editRequirement,
  emptyDraft,
  normalizeNumeric,
} from '../../lib/manual-evidence';
import { ManualEvidenceForm } from '../ManualEvidenceForm';
import { ToneBadge } from '../StatusBadge';

/**
 * Editing one value with its evidence. The class tag and its rules appear only for a criticality the host supplied;
 * unknown criticality keeps today's rule (evidence required). Editorial texts get live checks; they drop the evidence
 * field only with `editorialWithoutEvidence`, and Standard takes a justification only with `justificationOnly`, both
 * set by the host when the server accepts them. The save button says what is missing.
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
}: {
  criticality: Criticality | null;
  initialValue: string;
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
  const [value, setValue] = useState(initialValue);
  const [reason, setReason] = useState(initialReason);
  const [justification, setJustification] = useState('');
  const [evidence, setEvidence] = useState<ManualEvidenceDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  return (
    <div className="space-y-5 rounded-lg border p-4" data-criticality={criticality ?? 'UNKNOWN'}>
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
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        {error ? (
          <p className="w-full text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t('product:audit.editNote')}</p>
        <Button disabled={saving} type="button" variant="outline" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Button>
        <Button disabled={!canSave} type="button" onClick={() => void save()}>
          {saving ? <Spinner className="mr-2" /> : <Save aria-hidden className="mr-2 h-4 w-4" />}
          {t(requirement.canSave && checksFailed ? 'attributes:evidencePanel.save.fixChecks' : requirement.labelKey)}
        </Button>
      </div>
    </div>
  );
}
