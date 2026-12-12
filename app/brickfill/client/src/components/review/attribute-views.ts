import type { TFunction } from '../../i18n/translator';
import type { CatalogRows } from '../../lib/catalog-query';
import type { BundleAttribute } from '../../lib/decision';
import { attributeCodeOf, distinctSources, evidenceState, rankReferences, referenceOf } from '../../lib/evidence';
import { attributeReason, type IssueRow } from '../../lib/issues';
import type { ManualEvidence } from '../../lib/manual-evidence';
import type { AttributeView, EvidenceReference } from '../evidence/types';

/*
 * One attribute as the evidence panel shows it: the catalog's attribute row, the sources behind the value, the
 * reviewer's own evidence, the active edit and the checks it failed, joined with what the review bundle says about its
 * criticality. This is the join the 0.4 product page did inline; it lives here so the workstation and its tests can
 * use it without a screen.
 */

export interface AttributeOverride {
  id: number;
  attribute_code: string;
  attribute_name: string;
  value: string;
  reason: string;
  created_by: string;
  created_at: string;
}

interface VisualAttribute {
  code: string;
  value?: string | null;
  candidate_value?: string | null;
  visual_evidence?: EvidenceReference[];
}

/** What the enrichment generated: the facts, the FAQ and the attributes with their captures. */
export interface GeneratedPayload {
  fact_sheet?: Array<{ name: string; items: Array<{ label: string; value: string }> }>;
  faq?: Array<{ question: string; answer: string; source_urls: string[] }>;
  attributes?: VisualAttribute[];
}

/** Manifest of an evidence recapture; 'PILOT' and pilot.json are its stored contract. */
export interface RecaptureEvidence extends GeneratedPayload {
  capture_mode: 'PILOT';
  capture_run_id: string;
  source_run_id: string;
  ean: string;
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const normalizeEvidenceUrl = (url: string) => url.replace(/\/$/, '');
const asBoolean = (value: unknown) => value === true || value === 1 || value === 'true';

function optionalText(row: object | undefined, name: string): string | null {
  const value = (row as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' && value.trim() ? value : null;
}

/** Localized reasons of the attribute state: codes from the pipeline, English text as the fallback. */
function reasonsFor(attribute: object): string[] {
  return [
    attributeReason(
      'rejection',
      optionalText(attribute, 'rejection_code'),
      optionalText(attribute, 'rejection_reason')
    ),
    attributeReason(
      'applicability',
      optionalText(attribute, 'applicability_code'),
      optionalText(attribute, 'applicability_reason')
    ),
  ].filter((reason): reason is string => Boolean(reason));
}

function candidateStatusLabel(t: TFunction, status: unknown, published = false): string {
  if (status === 'OUT_OF_VOCAB') {
    return published
      ? t('product:attributes.candidate.outOfVocabularyPreapproved')
      : t('product:attributes.candidate.outOfVocabulary');
  }
  if (status === 'CONFLICT') return t('product:attributes.candidate.conflict');
  return t('product:attributes.candidate.noEvidence');
}

export interface ViewSources {
  attributes: CatalogRows<'product_attributes'>;
  facts: CatalogRows<'product_facts'>;
  issues: CatalogRows<'product_issues'>;
  /** The result of the product, as the detail query returns it (a JSON text). */
  resultJson: unknown;
  recapture: RecaptureEvidence | null;
  overrides: readonly AttributeOverride[];
  manualEvidence: readonly ManualEvidence[];
  bundle: readonly BundleAttribute[];
}

/** The issues of the result by the attribute they are about. */
export function issuesByAttribute(issues: readonly IssueRow[]): Map<string, IssueRow[]> {
  const byCode = new Map<string, IssueRow[]>();
  for (const issue of issues) {
    const code = attributeCodeOf(issue.field);
    if (code) byCode.set(code, [...(byCode.get(code) ?? []), issue]);
  }
  return byCode;
}

export function buildAttributeViews(source: ViewSources, t: TFunction): AttributeView[] {
  const generated = parseJson<GeneratedPayload>(source.resultJson, {});
  const visualAttributes = source.recapture?.attributes ?? generated.attributes;
  const overrideByCode = new Map(source.overrides.map((item) => [item.attribute_code, item]));
  const criticalityByCode = new Map(source.bundle.map((item) => [item.code, item.criticality]));
  const issuesByCode = issuesByAttribute(source.issues);
  const evidenceByFact = new Map<string, EvidenceReference[]>();
  for (const fact of source.facts) {
    evidenceByFact.set(fact.fact_name, parseJson<EvidenceReference[]>(fact.evidence_json, []));
  }
  const referencesFor = (attribute: CatalogRows<'product_attributes'>[number]): EvidenceReference[] => {
    const visual = visualAttributes?.find((item) => item.code === attribute.attribute_code);
    if (visual?.visual_evidence?.length) return visual.visual_evidence;
    const names = parseJson<string[]>(attribute.source_fact_names_json, []);
    const urls = new Set(parseJson<string[]>(attribute.evidence_urls_json, []).map(normalizeEvidenceUrl));
    const references = names
      .flatMap((name) => evidenceByFact.get(name) ?? [])
      .filter((reference) => urls.has(normalizeEvidenceUrl(reference.url)));
    const covered = new Set(references.map((reference) => normalizeEvidenceUrl(reference.url)));
    return [
      ...references,
      ...Array.from(urls)
        .filter((url) => !covered.has(url))
        .map((url) => ({ url })),
    ];
  };
  const expectsCapture = (code: string) =>
    visualAttributes?.some((item) => item.code === code && item.visual_evidence !== undefined) ?? false;

  return source.attributes.map((attribute) => {
    const override = overrideByCode.get(attribute.attribute_code);
    const effectiveValue = override?.value ?? attribute.attribute_value ?? null;
    const candidateOnly = !effectiveValue && Boolean(attribute.candidate_value);
    const outOfVocabulary = attribute.mapping_status === 'OUT_OF_VOCAB';
    const ranked = rankReferences(referencesFor(attribute));
    const reference = referenceOf(ranked);
    const references = distinctSources(ranked, reference);
    const manualEvidence = source.manualEvidence.filter((item) => item.attribute_code === attribute.attribute_code);
    const captureExpected = expectsCapture(attribute.attribute_code);
    return {
      code: attribute.attribute_code,
      name: attribute.attribute_name,
      required: asBoolean(attribute.required),
      applicable: asBoolean(attribute.applicable),
      candidateOnly,
      candidateLabel:
        candidateOnly || outOfVocabulary
          ? candidateStatusLabel(t, attribute.mapping_status, Boolean(effectiveValue))
          : null,
      aiValue: (candidateOnly ? attribute.candidate_value : attribute.attribute_value) ?? null,
      effectiveValue,
      confidence: attribute.confidence as number | string | null | undefined,
      criticality: criticalityByCode.get(attribute.attribute_code) ?? null,
      override,
      references,
      reference,
      manualEvidence,
      captureExpected,
      evidence: evidenceState({
        hasValue: Boolean(effectiveValue),
        references,
        manualCount: manualEvidence.length,
        captureExpected,
      }),
      observation: attribute.observation ?? null,
      reasons: reasonsFor(attribute),
      issues: issuesByCode.get(attribute.attribute_code) ?? [],
    };
  });
}
