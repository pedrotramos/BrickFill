import type { BundleAttribute } from '../../lib/decision';
import { matchesSearch } from '../../lib/search';

/*
 * The workstation shows first what needs a person (ui-spec §4.5.2, the Pareto move): "To check", then what a person
 * already checked, then "Verified by rule" collapsed. The server says each value's check state; this module only
 * groups them, says why a value is to be checked, and walks through them. It never decides a state.
 */

export interface ReviewRow {
  code: string;
  name: string;
  /** The value shown: the active edit, or the AI value. */
  value: string | null;
  aiValue: string | null;
  confidence: number | null;
  criticality: BundleAttribute['criticality'];
  checkState: BundleAttribute['checkState'];
  hasEvidence: boolean;
  required: boolean;
  applicable: boolean;
  edited: boolean;
  /** Validation issues of the value (from the result's checks). */
  issueCount: number;
}

export function toReviewRow(attribute: BundleAttribute, issueCount = 0): ReviewRow {
  return {
    code: attribute.code,
    name: attribute.name?.trim() || attribute.code,
    value: attribute.value,
    aiValue: attribute.aiValue,
    confidence: attribute.confidence,
    criticality: attribute.criticality,
    checkState: attribute.checkState,
    hasEvidence: attribute.hasEvidence,
    required: attribute.required,
    applicable: attribute.applicable,
    edited: attribute.edited,
    issueCount,
  };
}

/** A rule counts a value as verified from this confidence (the server's constant, shown to the reviewer as well). */
export const LOW_CONFIDENCE = 0.7;

export type ToCheckReason =
  | 'NO_REFERENCE'
  | 'REQUIRED_EMPTY'
  | 'CLEARED'
  | 'CHECK_FAILED'
  | 'LOW_CONFIDENCE'
  | 'UNVERIFIED';

const filled = (row: ReviewRow) => Boolean(row.value?.trim());
const emptyRequired = (row: ReviewRow) => row.required && row.applicable && !filled(row);
const isChecked = (row: ReviewRow) => row.checkState === 'ACCEPTED' || row.checkState === 'EDITED';

/** Why a value is on the person's list; empty when it is not. */
export function toCheckReasons(row: ReviewRow): ToCheckReason[] {
  const reasons: ToCheckReason[] = [];
  if (!isChecked(row)) {
    if (filled(row) && !row.hasEvidence && row.checkState !== 'VERIFIED_BY_RULE') reasons.push('NO_REFERENCE');
    if (emptyRequired(row)) reasons.push('REQUIRED_EMPTY');
    if (row.checkState === 'CLEARED') reasons.push('CLEARED');
    if (row.checkState !== 'VERIFIED_BY_RULE') {
      if (row.issueCount > 0) reasons.push('CHECK_FAILED');
      if (row.confidence !== null && row.confidence < LOW_CONFIDENCE) reasons.push('LOW_CONFIDENCE');
      if (row.checkState === 'TO_CHECK' && reasons.length === 0) reasons.push('UNVERIFIED');
    }
  }
  return reasons;
}

export interface AttributeGroups {
  toCheck: ReviewRow[];
  checked: ReviewRow[];
  verified: ReviewRow[];
  counts: { toCheck: number; checked: number; verified: number };
}

const CRITICAL_FIRST = (a: ReviewRow, b: ReviewRow) =>
  Number(b.criticality === 'CRITICAL') - Number(a.criticality === 'CRITICAL');

export function groupAttributes(rows: readonly ReviewRow[], search = ''): AttributeGroups {
  const toCheck: ReviewRow[] = [];
  const checked: ReviewRow[] = [];
  const verified: ReviewRow[] = [];
  for (const row of rows) {
    if (!row.applicable && !filled(row)) continue;
    if (!matchesSearch(search, [row.name, row.code, row.value, row.aiValue])) continue;
    if (isChecked(row)) checked.push(row);
    else if (emptyRequired(row) || row.checkState === 'TO_CHECK' || row.checkState === 'CLEARED') toCheck.push(row);
    else verified.push(row);
  }
  // Array.prototype.sort is stable: equal criticality keeps the order of the result
  toCheck.sort(CRITICAL_FIRST);
  return {
    toCheck,
    checked,
    verified,
    counts: { toCheck: toCheck.length, checked: checked.length, verified: verified.length },
  };
}

/** The codes in the order K (next) and J (previous) walk them: only what is on screen (a collapsed group is skipped). */
export function visibleOrder(groups: AttributeGroups, expanded: { checked: boolean; verified: boolean }): string[] {
  return [
    ...groups.toCheck,
    ...(expanded.checked ? groups.checked : []),
    ...(expanded.verified ? groups.verified : []),
  ].map((row) => row.code);
}

/** One step through the values; stops at the ends. Nothing selected: K (next) starts at the first, J (previous) at the last. */
export function moveSelection(order: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (order.length === 0) return null;
  const index = current === null ? -1 : order.indexOf(current);
  if (index < 0) return delta > 0 ? order[0]! : order[order.length - 1]!;
  return order[Math.min(order.length - 1, Math.max(0, index + delta))]!;
}

/** After A: the next value still to check, from the top again at the end; null when nothing is left. */
export function nextToCheck(groups: AttributeGroups, from: string | null): string | null {
  const codes = groups.toCheck.map((row) => row.code);
  if (codes.length === 0) return null;
  const index = from === null ? -1 : codes.indexOf(from);
  const next = codes[(index + 1) % codes.length]!;
  return next === from ? null : next;
}
