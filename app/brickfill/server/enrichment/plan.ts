import { createHash } from 'node:crypto';
import type { WorkflowState } from '../workflow';

/**
 * The enrichment plan (design 4.13): what a request would do, computed from facts and nothing else, so what the person
 * saw in the dialog is what the confirmation re-computes and compares. Pure: the SQL that gathers the facts lives in
 * facts.ts and is tested against Postgres.
 */

/** A plan lives ten minutes: after that the dialog asks again. */
export const PLAN_TTL_MS = 10 * 60_000;
/** Credits one product spends when the app has no history to take a median from (design 4.2; `docs/finops.md`: 5-10). */
export const FALLBACK_PER_PRODUCT = { min: 5, median: 8, max: 10 } as const;
/** A product takes about this long (design 4.5); the job works `concurrency` products at a time. */
export const MINUTES_PER_PRODUCT = 14;
export const DEFAULT_CONCURRENCY = 2;

export type SkipReason =
  | 'ALREADY_OPEN'
  | 'USER_LIMIT'
  | 'BUDGET'
  | 'NOT_FOUND'
  | 'INACTIVE'
  | 'HAS_IMAGES'
  | 'NO_PERMISSION';

/** One product as the database knows it, in the order the request named it. */
export interface ProductFact {
  ean: string;
  title: string | null;
  found: boolean;
  active: boolean;
  /** A work item of this product is queued, claimed or running. */
  open: boolean;
  /** `null` when the product has no workflow state (it is not in the catalog). */
  workflowState: WorkflowState | null;
  /** Higher first: the impact score when there are signals. */
  priority: number;
  /** Tries so far (a retry carries it on; the job adds one when it claims the item). */
  attempt: number;
}

export interface PlanContext {
  products: ProductFact[];
  user: { used: number; limit: number | null };
  budget: { monthly: number | null; used: number };
  /** Credits per finished item over the last 200; `null` or an empty sample when the job collected none. */
  history: { sampleSize: number; min: number; median: number; max: number } | null;
  /** Products the job works at the same time (the job's `concurrency`). */
  concurrency?: number;
}

export interface PlanItem {
  ean: string;
  title: string | null;
  priority: number;
  attempt: number;
  /** For a reopened product: the state its current content leaves. */
  fromState?: WorkflowState;
}

export interface PlanSkip {
  ean: string;
  title: string | null;
  reason: SkipReason;
}

export interface PlanBody {
  willRun: PlanItem[];
  reopens: PlanItem[];
  skipped: PlanSkip[];
  /** Credits reserved per product, the median rounded up. */
  reservation: number;
  estimate: {
    creditsMin: number;
    creditsMedian: number;
    creditsMax: number;
    minutes: number;
    perProduct: { min: number; median: number; max: number };
    basis: 'HISTORY' | 'DEFAULT';
    sampleSize: number;
  };
  limits: {
    userUsed: number;
    userLimit: number | null;
    userRemaining: number | null;
    workspaceUsed: number;
    workspaceBudget: number | null;
  };
}

const NEVER_ENRICHED: ReadonlySet<WorkflowState | null> = new Set(['NOT_ENRICHED', null]);

function perProduct(history: PlanContext['history']): {
  range: PlanBody['estimate']['perProduct'];
  basis: 'HISTORY' | 'DEFAULT';
  size: number;
} {
  if (!history || history.sampleSize <= 0 || !(history.median > 0)) {
    return { range: { ...FALLBACK_PER_PRODUCT }, basis: 'DEFAULT', size: 0 };
  }
  const median = Math.ceil(history.median);
  return {
    range: { min: Math.min(Math.ceil(history.min), median), median, max: Math.max(Math.ceil(history.max), median) },
    basis: 'HISTORY',
    size: history.sampleSize,
  };
}

export function buildPlan(context: PlanContext): PlanBody {
  const { range, basis, size } = perProduct(context.history);
  const reservation = range.median;
  const skipped = new Map<string, PlanSkip>();
  const candidates: ProductFact[] = [];
  for (const product of context.products) {
    const skip = (reason: SkipReason) => skipped.set(product.ean, { ean: product.ean, title: product.title, reason });
    if (!product.found) skip('NOT_FOUND');
    else if (!product.active) skip('INACTIVE');
    else if (product.open) skip('ALREADY_OPEN');
    else candidates.push(product);
  }

  // Highest priority first (a stable sort keeps the order of the request among equals), then the limits in that order.
  const ordered = [...candidates].sort((a, b) => b.priority - a.priority);
  const remaining = context.user.limit === null ? Infinity : Math.max(0, context.user.limit - context.user.used);
  const accepted: ProductFact[] = [];
  for (const product of ordered) {
    const next = accepted.length + 1;
    if (accepted.length >= remaining) {
      skipped.set(product.ean, { ean: product.ean, title: product.title, reason: 'USER_LIMIT' });
    } else if (context.budget.monthly !== null && context.budget.used + next * reservation > context.budget.monthly) {
      skipped.set(product.ean, { ean: product.ean, title: product.title, reason: 'BUDGET' });
    } else {
      accepted.push(product);
    }
  }

  const item = (product: ProductFact): PlanItem => ({
    ean: product.ean,
    title: product.title,
    priority: product.priority,
    attempt: product.attempt,
  });
  const willRun = accepted.filter((p) => NEVER_ENRICHED.has(p.workflowState)).map(item);
  const reopens = accepted
    .filter((p) => !NEVER_ENRICHED.has(p.workflowState))
    .map((p) => ({ ...item(p), fromState: p.workflowState as WorkflowState }));

  const count = accepted.length;
  const concurrency = Math.max(1, context.concurrency ?? DEFAULT_CONCURRENCY);
  return {
    willRun,
    reopens,
    // in the order the request named them
    skipped: context.products.flatMap((p) => (skipped.has(p.ean) ? [skipped.get(p.ean)!] : [])),
    reservation,
    estimate: {
      creditsMin: count * range.min,
      creditsMedian: count * range.median,
      creditsMax: count * range.max,
      minutes: count === 0 ? 0 : Math.ceil(count / concurrency) * MINUTES_PER_PRODUCT,
      perProduct: range,
      basis,
      sampleSize: size,
    },
    limits: {
      userUsed: context.user.used,
      userLimit: context.user.limit,
      userRemaining: context.user.limit === null ? null : Math.max(0, context.user.limit - context.user.used),
      workspaceUsed: context.budget.used,
      workspaceBudget: context.budget.monthly,
    },
  };
}

/** Where each product of a plan went: `WILL_RUN`, `REOPEN` or the reason it was skipped. */
export function buckets(plan: PlanBody): Map<string, string> {
  const found = new Map<string, string>();
  for (const p of plan.willRun) found.set(p.ean, 'WILL_RUN');
  for (const p of plan.reopens) found.set(p.ean, 'REOPEN');
  for (const p of plan.skipped) found.set(p.ean, p.reason);
  return found;
}

/** What the plan was made under besides the products: the rules and settings, the images default, the request. */
export interface FingerprintInputs {
  /** The GTINs the plan stands for, in any order. */
  eans: string[];
  /** Whether images are collected unless the person says otherwise. */
  collectDefault: boolean;
  /** The rules the receipt shows: the instruction version and the templates of the planned products. */
  rules: {
    instructionsVersion: number | null;
    templates: { templateId: string; templateRevision: number; products: number }[];
  };
  /** The revisions of the settings, category settings and requirement and criticality overrides (`rulesStamp`). */
  stamp: string;
}

/**
 * What makes a plan stale: everything the receipt shows or the job will use. Which product went where, what a
 * product reserves, the limits and the estimate (credits, minutes), the images default, the set of products, and the
 * rules (instruction version, templates and their revisions, settings, overrides). Not the titles, the order or how
 * much anybody used so far (those move whenever anybody asks for anything).
 */
export function fingerprint(plan: PlanBody, inputs?: FingerprintInputs): string {
  const entries = [...buckets(plan)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ean, bucket]) => `${ean}:${bucket}`);
  const parts: unknown[] = [
    plan.reservation,
    entries,
    plan.limits.userLimit,
    plan.limits.workspaceBudget,
    plan.estimate.perProduct,
    plan.estimate.basis,
    plan.estimate.sampleSize,
    plan.estimate.minutes,
  ];
  if (inputs) {
    parts.push(
      [...inputs.eans].sort(),
      inputs.collectDefault,
      inputs.rules.instructionsVersion,
      [...inputs.rules.templates]
        .sort((a, b) => (a.templateId < b.templateId ? -1 : a.templateId > b.templateId ? 1 : 0))
        .map((t) => [t.templateId, t.templateRevision, t.products]),
      inputs.stamp
    );
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface PlanChange {
  ean: string;
  from: string;
  to: string;
}

/** The products that moved between two plans, for the dialog to highlight. */
export function diffPlans(before: PlanBody, after: PlanBody): PlanChange[] {
  const was = buckets(before);
  const now = buckets(after);
  const changes: PlanChange[] = [];
  for (const ean of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const from = was.get(ean) ?? 'ABSENT';
    const to = now.get(ean) ?? 'ABSENT';
    if (from !== to) changes.push({ ean, from, to });
  }
  return changes;
}
