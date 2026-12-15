import { z } from 'zod';
import type { EnrichmentRequest } from './enrichment';
import { runPath } from './runs';

/*
 * The enrichment plan as the dialog shows it (ui-spec 4.4). The server computes every number; this file only parses
 * the answer, groups it for reading and decides what the primary button may do. It never estimates a cost itself.
 */

/** The reasons the server gives for skipping a product, in the order the dialog lists them. */
export const SKIP_REASONS = [
  'NOT_FOUND',
  'INACTIVE',
  'ALREADY_OPEN',
  'HAS_IMAGES',
  'NO_PERMISSION',
  'USER_LIMIT',
  'BUDGET',
] as const;

const count = z.number().finite();
const nullableCount = z.number().finite().nullable();

const ItemSchema = z.object({
  ean: z.string(),
  title: z.string().nullable().optional().catch(null),
  priority: count.optional().catch(0),
  attempt: count.optional().catch(0),
  fromState: z.string().optional().catch(undefined),
});

const SkipSchema = z.object({
  ean: z.string(),
  title: z.string().nullable().optional().catch(null),
  // an unknown reason is kept: the dialog lists it with a neutral sentence
  reason: z.string(),
});

/** POST /api/enrichment/plan (and /api/runs/retry). Unknown fields are ignored. */
export const PlanSchema = z.object({
  planId: z.string().min(1),
  expiresAt: z.string().optional().catch(undefined),
  willRun: z.array(ItemSchema),
  reopens: z.array(ItemSchema),
  skipped: z.array(SkipSchema),
  reservation: count.optional().catch(undefined),
  estimate: z.object({
    creditsMin: count,
    creditsMedian: count,
    creditsMax: count,
    minutes: count,
    perProduct: z.object({ min: count, median: count, max: count }),
    basis: z.string().catch('DEFAULT'),
    sampleSize: count.catch(0),
  }),
  limits: z.object({
    userUsed: count,
    userLimit: nullableCount,
    userRemaining: nullableCount.optional().catch(null),
    workspaceUsed: count,
    workspaceBudget: nullableCount,
  }),
  rules: z
    .object({
      instructionsVersion: nullableCount.optional().catch(null),
      templateId: z.string().nullable().optional().catch(null),
      templateRevision: nullableCount.optional().catch(null),
      templates: z
        .array(z.object({ templateId: z.string(), templateRevision: count, products: count }))
        .optional()
        .catch([]),
    })
    .catch({ instructionsVersion: null, templateId: null, templateRevision: null, templates: [] }),
  images: z.object({ collectDefault: z.boolean() }).catch({ collectDefault: true }),
  scope: z.record(z.string(), z.unknown()).optional().catch({}),
  retryOf: z.string().optional().catch(undefined),
});

export type Plan = z.infer<typeof PlanSchema>;
export type PlanItem = Plan['willRun'][number];

/** Every product the plan moved: what runs, what reopens a review. */
export const planRunCount = (plan: Plan): number => plan.willRun.length + plan.reopens.length;

export interface SkipGroup {
  reason: string;
  items: { ean: string; title: string | null }[];
}

/** The skipped products grouped by reason: plain reasons first, the limits last, a reason never seen at the end. */
export function skipGroups(plan: Plan): SkipGroup[] {
  const groups = new Map<string, SkipGroup>();
  for (const skip of plan.skipped) {
    const group = groups.get(skip.reason) ?? { reason: skip.reason, items: [] };
    group.items.push({ ean: skip.ean, title: skip.title ?? null });
    groups.set(skip.reason, group);
  }
  const rank = (reason: string) => {
    const index = (SKIP_REASONS as readonly string[]).indexOf(reason);
    return index === -1 ? SKIP_REASONS.length : index;
  };
  return [...groups.values()].sort((a, b) => rank(a.reason) - rank(b.reason));
}

export type LimitKind = 'USER_LIMIT' | 'BUDGET';

export type ConfirmationState =
  | { kind: 'ready'; canConfirm: true; count: number }
  | { kind: 'overLimit'; limit: LimitKind; canConfirm: false; count: number; over: number }
  | { kind: 'blocked'; limit: LimitKind; canConfirm: false; count: number }
  | { kind: 'nothing'; canConfirm: false; count: number };

/**
 * What the primary button may do. The server already cut the plan to what the limits allow and listed the rest as
 * skipped for `USER_LIMIT` or `BUDGET`; the person still has to accept that cut ("Reduce to what fits") before the
 * button works, so a run smaller than the one they asked for is never started by surprise.
 */
export function confirmationState(plan: Plan, { reduced }: { reduced: boolean }): ConfirmationState {
  const runs = planRunCount(plan);
  const over = plan.skipped.filter((skip) => skip.reason === 'USER_LIMIT' || skip.reason === 'BUDGET');
  // the budget is named first: only an admin can change it
  const limit: LimitKind | null = over.some((skip) => skip.reason === 'BUDGET')
    ? 'BUDGET'
    : over.length > 0
      ? 'USER_LIMIT'
      : null;
  if (runs === 0)
    return limit
      ? { kind: 'blocked', limit, canConfirm: false, count: 0 }
      : { kind: 'nothing', canConfirm: false, count: 0 };
  if (limit && !reduced) return { kind: 'overLimit', limit, canConfirm: false, count: runs, over: over.length };
  return { kind: 'ready', canConfirm: true, count: runs };
}

/** The person's daily products: used so far and after this run (limit `null` = none). */
export function dailyAfter(plan: Plan): { used: number; after: number; limit: number | null } {
  return { used: plan.limits.userUsed, after: plan.limits.userUsed + planRunCount(plan), limit: plan.limits.userLimit };
}

export type BudgetLevel = 'none' | 'ok' | 'warning' | 'full';

/** The monthly workspace budget: an amber note from 80%, new requests blocked at 100% (the server enforces it). */
export function budgetLevel(plan: Plan): BudgetLevel {
  const { workspaceBudget: budget, workspaceUsed: used } = plan.limits;
  if (budget === null) return 'none';
  if (budget <= 0 || used >= budget) return 'full';
  return used / budget >= 0.8 ? 'warning' : 'ok';
}

/** The products to plan again when the reopened ones are left out or put back (the plan already knows every product). */
export function replanEans(plan: Plan, { withoutReopens }: { withoutReopens: boolean }): string[] {
  const reopened = new Set(plan.reopens.map((item) => item.ean));
  const listed = [...plan.willRun, ...plan.reopens, ...plan.skipped].map((item) => item.ean);
  return [...new Set(listed)].filter((ean) => !(withoutReopens && reopened.has(ean)));
}

/** Titles the person has already seen, by GTIN, to name a product that moved. */
export function planTitles(plan: Plan): Map<string, string | null> {
  const titles = new Map<string, string | null>();
  for (const item of [...plan.willRun, ...plan.reopens, ...plan.skipped]) titles.set(item.ean, item.title ?? null);
  return titles;
}

export interface PlanChange {
  ean: string;
  from: string;
  to: string;
}

export interface DescribedChange extends PlanChange {
  title: string | null;
}

export function describeChanges(changes: PlanChange[], titles: Map<string, string | null>): DescribedChange[] {
  return changes.map((change) => ({ ...change, title: titles.get(change.ean) ?? null }));
}

/** The `conflict.changes` of a PLAN_STALE 409, read defensively: anything else is no change at all. */
export function readPlanChanges(raw: unknown): PlanChange[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): PlanChange[] => {
    if (!entry || typeof entry !== 'object') return [];
    const { ean, from, to } = entry as Record<string, unknown>;
    return typeof ean === 'string' && typeof from === 'string' && typeof to === 'string' ? [{ ean, from, to }] : [];
  });
}

/** A key per time the dialog opens: the server answers a second send with the first request instead of a new one. */
export function newIdempotencyKey(): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `bf-${random}`;
}

export interface ConfirmBody {
  planId: string;
  idempotencyKey: string;
  collectImages: boolean;
}

export const confirmBody = (plan: Plan, idempotencyKey: string, collectImages: boolean): ConfirmBody => ({
  planId: plan.planId,
  idempotencyKey,
  collectImages,
});

/** The 202 body of POST /api/enrichment/requests. */
export const CreatedRequestSchema = z.object({
  requestId: z.string().optional().catch(undefined),
  id: z.string(),
  state: z.string().catch('QUEUED'),
  eans: z.array(z.string()).catch([]),
  items: z.array(z.object({ ean: z.string(), state: z.string() })).catch([]),
  collectImages: z.boolean().catch(false),
  planId: z.string().nullable().optional().catch(null),
  replayed: z.boolean().optional().catch(undefined),
});

export type CreatedRequest = z.infer<typeof CreatedRequestSchema>;

/** The request the screens track right after the confirmation, before the next read of the list. */
export function toEnrichmentRequest(created: CreatedRequest, now: Date = new Date()): EnrichmentRequest {
  const open = created.state === 'QUEUED' || created.state === 'RUNNING';
  return {
    id: created.id,
    runId: null,
    eans: created.eans,
    requestedBy: '',
    requestedAt: now.toISOString(),
    state: open ? (created.state as 'QUEUED' | 'RUNNING') : 'QUEUED',
    runUrl: null,
    message: null,
  };
}

/**
 * What follows a confirmed request: the screens register it, then the app lands on its run, where the stages and the
 * products can be followed (single and batch alike).
 */
export function followStartedRun(
  created: CreatedRequest,
  { onStarted, navigate }: { onStarted: (request: EnrichmentRequest) => void; navigate: (path: string) => void }
): void {
  onStarted(toEnrichmentRequest(created));
  navigate(runPath(created.id));
}

export interface RulesLine {
  templates: number;
  templateId: string | null;
  templateRevision: number | null;
  instructions: number | null;
}

/** "Rules applied": the one template and revision, or how many templates when the products use several. */
export function rulesLine(plan: Plan): RulesLine {
  const { rules } = plan;
  const listed = rules.templates ?? [];
  return {
    templates: rules.templateId ? 1 : listed.length,
    templateId: rules.templateId ?? null,
    templateRevision: rules.templateRevision ?? null,
    instructions: rules.instructionsVersion ?? null,
  };
}
