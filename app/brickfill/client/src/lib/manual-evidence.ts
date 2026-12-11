import { ensureOk } from './api-errors';

/** Evidence a reviewer attaches to an attribute value (stored in Lakebase; screenshots in the manual Volume). */
export interface ManualEvidence {
  id: number;
  attribute_code: string;
  attribute_name: string;
  override_id: number | null;
  source_url: string | null;
  excerpt: string | null;
  note: string | null;
  screenshot_path: string | null;
  created_by: string;
  created_at: string;
}

export interface ManualEvidenceDraft {
  sourceUrl: string;
  excerpt: string;
  note: string;
  file: File | null;
}

export const emptyDraft: ManualEvidenceDraft = { sourceUrl: '', excerpt: '', note: '', file: null };

export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** How much proof an attribute's value needs (ui-spec 4.5): Critical needs evidence, Standard a source or a justification, Editorial live checks. */
export type Criticality = 'CRITICAL' | 'STANDARD' | 'EDITORIAL';

const CRITICAL_CODE =
  /(^|[_\-.])(gtin|ean|upc|isbn|sku|height|width|depth|length|weight|dimension|dimensions|volume|voltage|amperage|power|wattage|allerg\w*|anvisa|compliance|certification|registration|warning)([_\-.]|$)|allergen|gtin|voltage|anvisa|net_?weight|gross_?weight/i;
const EDITORIAL_CODE =
  /^(title|name_?title|short_?description|long_?description|description|faq|bullets?|marketing_?text)$/i;

/** The bundle's own criticality wins; until it sends one, identity, measures and compliance are critical and copy is editorial. */
export function classifyCriticality({
  code,
  criticality,
}: {
  code: string;
  name?: string;
  criticality?: Criticality | null;
}): Criticality {
  if (criticality) return criticality;
  if (EDITORIAL_CODE.test(code)) return 'EDITORIAL';
  return CRITICAL_CODE.test(code) ? 'CRITICAL' : 'STANDARD';
}

export type MissingPart = 'value' | 'source' | 'justification' | 'reason';

export interface EditRequirement {
  canSave: boolean;
  /** What is still missing, in the order to ask for it. */
  missing: MissingPart[];
  /** i18n key of the save button's text: it states what is missing. */
  labelKey: string;
}

const MIN_REASON = 3;
const MIN_JUSTIFICATION = 10;
const draftStarted = (draft: ManualEvidenceDraft) =>
  Boolean(draft.file || draft.sourceUrl.trim() || draft.excerpt.trim());

/**
 * Whether an edit can be saved and what it lacks, by criticality. A value and a reason are always needed. Critical
 * needs a valid source. Standard needs a source, or a one-line justification where the server accepts it
 * (`justificationOnly`); the server today refuses an edit without evidence, so by default Standard also needs one.
 * Editorial needs none (live checks stand in for it).
 */
export function editRequirement({
  criticality,
  value,
  reason,
  draft,
  justification = '',
  justificationOnly = false,
}: {
  criticality: Criticality;
  value: string;
  reason: string;
  draft: ManualEvidenceDraft;
  justification?: string;
  justificationOnly?: boolean;
}): EditRequirement {
  const missing: MissingPart[] = [];
  if (!value.trim()) missing.push('value');
  const sourceOk = !draftProblem(draft);
  let sourceKey = 'addSource';
  if (criticality === 'STANDARD' && justificationOnly) {
    if (!sourceOk && justification.trim().length < MIN_JUSTIFICATION) {
      missing.push('source');
      sourceKey = 'addSourceOrJustification';
    }
  } else if (criticality !== 'EDITORIAL' && !sourceOk) {
    missing.push('source');
  }
  if (reason.trim().length < MIN_REASON) missing.push('reason');
  const invalidStart = missing.includes('source') && draftStarted(draft);
  const first = missing[0];
  const labelKey = !first
    ? 'ready'
    : first === 'value'
      ? 'addValue'
      : first === 'source'
        ? invalidStart
          ? 'fixEvidence'
          : sourceKey
        : 'addReason';
  return { canSave: missing.length === 0, missing, labelKey: `attributes:evidencePanel.save.${labelKey}` };
}

/** The first accepted image of a paste, drop or file chooser (all three share it); null when there is none. */
export function pickImageFile(files: ArrayLike<File> | null | undefined): File | null {
  return Array.from(files ?? []).find((item) => ACCEPTED_IMAGE_TYPES.includes(item.type)) ?? null;
}

/** Postel: a numeric edit accepts "1,5" and "1.5" (and "1.234,5" / "1,234.5"); stored with a point. Anything else is untouched. */
export function normalizeNumeric(input: string): string {
  const text = input.trim();
  if (!/^\d[\d.,]*$/.test(text)) return input;
  const lastComma = text.lastIndexOf(',');
  const lastPoint = text.lastIndexOf('.');
  if (lastComma < 0 && lastPoint < 0) return text;
  const decimal = lastComma > lastPoint ? ',' : '.';
  const other = decimal === ',' ? /\./g : /,/g;
  // a single separator kind is the decimal mark; the earlier ones of the other kind are thousands
  const normalized = text.replace(other, '').replace(decimal, '.');
  return /^\d+(\.\d+)?$/.test(normalized) ? normalized : input;
}

export function manualEvidenceFileUrl(path: string): string {
  return `/api/files/manual_evidence/raw?${new URLSearchParams({ path })}`;
}

/**
 * Same rule as the server: a screenshot, or an https source together with the excerpt that proves the value.
 * Returns the i18n key of the problem (translate with `t`), or null when the draft is valid.
 */
export function draftProblem(draft: ManualEvidenceDraft): string | null {
  const url = draft.sourceUrl.trim();
  if (draft.file) {
    if (!ACCEPTED_IMAGE_TYPES.includes(draft.file.type)) return 'product:evidenceForm.problems.imageType';
    if (draft.file.size > MAX_SCREENSHOT_BYTES) return 'product:evidenceForm.problems.imageSize';
  }
  if (url && !/^https:\/\/\S+$/.test(url)) return 'product:evidenceForm.problems.https';
  if (!draft.file && !(url && draft.excerpt.trim())) return 'product:evidenceForm.problems.missing';
  return null;
}

/** Upload the screenshot (validated again by the server) and build the evidence body the API expects. */
export async function evidencePayload(ean: string, attributeCode: string, draft: ManualEvidenceDraft) {
  let screenshotPath: string | undefined;
  if (draft.file) {
    const response = await fetch(
      `/api/products/${ean}/attributes/${encodeURIComponent(attributeCode)}/evidence-files`,
      // X-BrickFill-Upload: required by the server's CSRF check (server/security/origin-check.ts)
      { method: 'POST', headers: { 'Content-Type': draft.file.type, 'X-BrickFill-Upload': '1' }, body: draft.file }
    );
    await ensureOk(response, 'errors:SCREENSHOT_SAVE_FAILED');
    screenshotPath = ((await response.json()) as { path: string }).path;
  }
  return {
    sourceUrl: draft.sourceUrl.trim() || undefined,
    excerpt: draft.excerpt.trim() || undefined,
    note: draft.note.trim() || undefined,
    screenshotPath,
  };
}

export async function addManualEvidence(
  ean: string,
  attributeCode: string,
  attributeName: string,
  draft: ManualEvidenceDraft,
  /** Run of the result shown: evidence of an AI value supports that run's value only. */
  runId: string | null
): Promise<void> {
  const body = await evidencePayload(ean, attributeCode, draft);
  const response = await fetch(`/api/products/${ean}/attributes/${encodeURIComponent(attributeCode)}/evidence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, attributeName, runId }),
  });
  await ensureOk(response, 'errors:EVIDENCE_SAVE_FAILED');
}

export async function removeManualEvidence(ean: string, attributeCode: string, id: number): Promise<void> {
  const response = await fetch(`/api/products/${ean}/attributes/${encodeURIComponent(attributeCode)}/evidence/${id}`, {
    method: 'DELETE',
  });
  await ensureOk(response, 'errors:EVIDENCE_REMOVE_FAILED');
}
