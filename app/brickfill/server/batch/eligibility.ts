import { createHash } from 'node:crypto';
import { computeBlockers, type BlockerPolicy, type ReviewSchemas } from '../blockers';
import type { Queryable } from '../lakebase-lock';
import type { LakebaseQuery } from '../lakebase-queries';
import { readImageFacts } from '../images/store';
import { currentRun } from '../review-decision';
import type { BatchPolicy } from './policy';
import { sampleSize } from './sample';

/**
 * Who may be in a batch (design 4.8). A product is eligible when it is untouched since its result (AWAITING_REVIEW:
 * no reviewer action, never approved), has no exception, no validation issue of severity ERROR or WARNING, every
 * required attribute has evidence, every CRITICAL attribute was verified by a rule (not merely accepted), its image
 * set (if it has one) is confirmed for the current run, and nothing else blocks a single approval (the same
 * `computeBlockers`, with the same image facts, the single approval asks; an unconfirmed set blocks it, so it blocks
 * the batch too). The first reason that fails is the product's reason.
 */
export const INELIGIBLE_REASONS = [
  'NOT_AWAITING_REVIEW',
  'EXCEPTION',
  'VALIDATION_ISSUES',
  'NO_CONTENT',
  'CRITICAL_NOT_VERIFIED',
  'REQUIRED_WITHOUT_EVIDENCE',
  'BLOCKED',
  'IMAGES_NOT_READY',
  /** The result of the product is not the one the batch was drawn on (release time only). */
  'RESULT_CHANGED',
  /** An audit event was written for the product after the batch was drawn (release time only). */
  'CHANGED_SINCE_DRAWN',
] as const;
export type IneligibleReason = (typeof INELIGIBLE_REASONS)[number];

/** A product as the `batch_eligible` query returns it. */
export interface CandidateRow {
  ean: string;
  title: string | null;
  subcategoryId: string | null;
  state: string;
  runId: string;
  exceptionCode: string | null;
  issueCount: number;
  lastEventId: string | null;
}

export interface EligibilityContext {
  schemas: ReviewSchemas;
  policy: BatchPolicy;
  blockerPolicy: BlockerPolicy;
  /** Who is approving: the blockers include "the person who edited cannot approve" when the deployment asks for it. */
  approver: string;
}

/** The most products one eligibility read looks at; the answer says when it stopped there. */
export const SCAN_LIMIT = 2000;

const text = (value: unknown) => (typeof value === 'string' ? value : null);

export function candidateOf(row: Record<string, unknown>): CandidateRow {
  return {
    ean: String(row.ean),
    title: text(row.display_title),
    subcategoryId: text(row.subcategory_id),
    state: String(row.workflow_state),
    runId: String(row.run_id),
    exceptionCode: text(row.exception_code),
    issueCount: Number(row.issue_count ?? 0),
    lastEventId: text(row.last_event_id),
  };
}

/** Values of the `batch_eligible` parameters, in the order the compiled query wants them. */
export function eligibleValues(
  query: LakebaseQuery,
  values: { category: string | null; ean: string | null; scanLimit: number }
): unknown[] {
  return query.parameters.map((name) =>
    name === 'category' ? values.category : name === 'ean' ? values.ean : values.scanLimit
  );
}

/**
 * The hash a release compares: the sorted "ean:run:last event" lines of the products. Any edit, evidence, check, new
 * result or new audit event of a product changes it.
 */
export function eligibilityHashOf(items: { ean: string; runId: string; lastEventId: string | null }[]): string {
  const lines = items.map((item) => `${item.ean}:${item.runId}:${item.lastEventId ?? ''}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

const IMAGE_BLOCKERS = new Set<string>([
  'IMAGES_NOT_CONFIRMED',
  'IMAGE_PROCESSING',
  'IMAGES_BELOW_MINIMUM',
  'RIGHTS_NOT_CLEARED',
]);

/**
 * The reason a product cannot be in a batch, or undefined when it can. Reads the facts of the product on `db`: the
 * pool for the count, the product's own locked transaction at release.
 */
export async function reasonFor(
  db: Queryable,
  context: EligibilityContext,
  candidate: CandidateRow
): Promise<IneligibleReason | undefined> {
  if (candidate.state !== 'AWAITING_REVIEW') return 'NOT_AWAITING_REVIEW';
  if (candidate.exceptionCode) return 'EXCEPTION';
  if (candidate.issueCount > 0) return 'VALIDATION_ISSUES';
  const run = await currentRun(db, context.schemas.results, candidate.ean);
  if (!run || run.runId !== candidate.runId) return 'RESULT_CHANGED';
  // the images are read as the single approval reads them (the current run's rows, the set confirmed for this run), so
  // a product the batch takes is one the single approval would not block on its images
  const images = await readImageFacts(db, context.schemas, candidate.ean, run);
  const { facts, blockers } = await computeBlockers(db, context.schemas, candidate.ean, run, {
    approver: context.approver,
    policy: context.blockerPolicy,
    images,
  });
  if (!facts.hasContent) return 'NO_CONTENT';
  const filled = (value: string | null) => Boolean(value?.trim());
  if (
    facts.attributes.some(
      (attribute) =>
        attribute.applicable &&
        attribute.criticality === 'CRITICAL' &&
        filled(attribute.value) &&
        attribute.checkState !== 'VERIFIED_BY_RULE'
    )
  ) {
    return 'CRITICAL_NOT_VERIFIED';
  }
  if (
    facts.attributes.some(
      (attribute) => attribute.applicable && attribute.required && filled(attribute.value) && !attribute.hasEvidence
    )
  ) {
    return 'REQUIRED_WITHOUT_EVIDENCE';
  }
  if (blockers.some((blocker) => IMAGE_BLOCKERS.has(blocker.code))) return 'IMAGES_NOT_READY';
  if (blockers.length) return 'BLOCKED';
  return undefined;
}

export interface EligibilityReport {
  scanned: number;
  truncated: boolean;
  /** Eligible products, by ean, at most `maxSize` of them: what a batch drawn now would hold. */
  eligible: CandidateRow[];
  /** Every eligible product found, even past `maxSize`. */
  eligibleTotal: number;
  notEligible: { reason: IneligibleReason; count: number }[];
  sampleSize: number;
  hash: string;
}

const CONCURRENCY = 8;

/** Evaluates the candidates, a few at a time, in order. */
export async function evaluateAll(
  db: Queryable,
  context: EligibilityContext,
  candidates: CandidateRow[]
): Promise<(IneligibleReason | undefined)[]> {
  const reasons: (IneligibleReason | undefined)[] = new Array<IneligibleReason | undefined>(candidates.length);
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const index = next;
      next += 1;
      reasons[index] = await reasonFor(db, context, candidates[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
  return reasons;
}

export function reportOf(
  candidates: CandidateRow[],
  reasons: (IneligibleReason | undefined)[],
  policy: BatchPolicy
): EligibilityReport {
  const eligibleAll = candidates
    .filter((_, index) => reasons[index] === undefined)
    .sort((a, b) => (a.ean < b.ean ? -1 : 1));
  const eligible = eligibleAll.slice(0, policy.maxSize);
  const counts = new Map<IneligibleReason, number>();
  for (const reason of reasons) if (reason) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return {
    scanned: candidates.length,
    truncated: candidates.length >= SCAN_LIMIT,
    eligible,
    eligibleTotal: eligibleAll.length,
    notEligible: [...counts]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
    sampleSize: sampleSize(eligible.length, policy),
    hash: eligibilityHashOf(
      eligible.map((item) => ({ ean: item.ean, runId: item.runId, lastEventId: item.lastEventId }))
    ),
  };
}
