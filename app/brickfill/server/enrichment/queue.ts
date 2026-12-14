import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Authz } from '../authz';
import { type EnrichmentConfig, parseEnrichmentEans } from '../enrichment-job';
import { withLock, type LockingPool, type Queryable } from '../lakebase-lock';
import type { Row } from '../settings-events';
import { EnrichmentError } from './errors';
import {
  loadProductFacts,
  loadRules,
  resolveScope,
  rulesStamp,
  type RulesSummary,
  type Schemas,
  type ScopeKind,
} from './facts';
import {
  buildPlan,
  diffPlans,
  fingerprint,
  type PlanBody,
  type PlanChange,
  type PlanContext,
  type PlanItem,
  type PlanSkip,
} from './plan';
import { planExpiry, PlanStore, type StoredPlan } from './plan-store';
import { budgetView } from '../authz/usage';
import { creditHistory, productsRequestedToday } from './usage';

/**
 * The plan and the queue (design 4.5, 4.13). `plan` is a dry run; `confirm` turns a plan into a request with its work
 * items and their credit reservation, in one transaction under the same lock the limits are checked under. Nothing
 * here starts a Jobs run: the dispatcher does, later, from what is durable in the table.
 */

export interface Person {
  email: string;
  id: string;
}

export interface QueueDeps {
  db: Queryable & { pool: LockingPool };
  schemas: Schemas;
  authz: Authz;
  config: EnrichmentConfig;
  now: () => Date;
  timezone: string;
  plans: PlanStore;
  directory: string;
  concurrency: number;
  /** Whether images are collected unless the person says otherwise (`/api/config` images.defaultCollect). */
  collectDefault: boolean;
}

export type PlanInput = { kind: 'EANS'; eans: string[] } | { kind: 'RETRY'; eans: string[]; runId: string } | ScopeKind;

/** The plan as the API answers it. */
export interface PlanResponse extends PlanBody {
  planId: string;
  expiresAt: string;
  scope: Record<string, unknown>;
  rules: RulesSummary;
  images: { collectDefault: boolean };
  retryOf?: string;
}

const MAX_CATEGORY = 200;

const asText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The body of POST /api/enrichment/plan: `{ eans }`, or `{ scope }` where scope is `{ eans }`, `{ kind:
 * 'CATEGORY_GAP', category }` or `{ kind: 'TOP_IMPACT', n, category? }`. Anything else is a 400 with a code, never a 500.
 */
export function parsePlanInput(body: unknown, max: number): PlanInput {
  const eans = (value: unknown): PlanInput => {
    const parsed = parseEnrichmentEans(value, max);
    if (!parsed.ok) throw new EnrichmentError(400, parsed.code);
    return { kind: 'EANS', eans: parsed.eans };
  };
  if (!isRecord(body)) throw new EnrichmentError(400, 'INVALID_EAN');
  if (body.eans !== undefined && body.scope !== undefined) throw new EnrichmentError(400, 'INVALID_PLAN');
  if (body.scope === undefined) return eans(body.eans);
  const scope = body.scope;
  if (!isRecord(scope)) throw new EnrichmentError(400, 'INVALID_PLAN');
  if (scope.eans !== undefined && scope.kind === undefined) return eans(scope.eans);
  if (scope.kind === 'CATEGORY_GAP') {
    const category = asText(scope.category, MAX_CATEGORY);
    if (!category) throw new EnrichmentError(400, 'INVALID_PLAN');
    return { kind: 'CATEGORY_GAP', category };
  }
  if (scope.kind === 'TOP_IMPACT') {
    if (typeof scope.n !== 'number' || !Number.isInteger(scope.n) || scope.n < 1) {
      throw new EnrichmentError(400, 'INVALID_PLAN');
    }
    if (scope.n > max) throw new EnrichmentError(400, 'ENRICHMENT_TOO_MANY');
    if (scope.category !== undefined && asText(scope.category, MAX_CATEGORY) === null) {
      throw new EnrichmentError(400, 'INVALID_PLAN');
    }
    const category = scope.category === undefined ? undefined : (asText(scope.category, MAX_CATEGORY) ?? undefined);
    return category === undefined ? { kind: 'TOP_IMPACT', n: scope.n } : { kind: 'TOP_IMPACT', n: scope.n, category };
  }
  throw new EnrichmentError(400, 'INVALID_PLAN');
}

const ConfirmBody = z.object({
  planId: z.uuid(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  collectImages: z.boolean().optional(),
});

export interface RequestView {
  requestId: string;
  id: string;
  state: string;
  eans: string[];
  items: { ean: string; state: string }[];
  collectImages: boolean;
  planId: string | null;
}

export interface Confirmation {
  /** 202 for a new request, 200 for the replay of an idempotency key. */
  status: 200 | 202;
  body: RequestView & { replayed?: true };
}

/** The payload a key stands for: the plan, its GTINs in a fixed order, and whether images are collected. */
const payloadHash = (planId: string, eans: string[], collectImages: boolean) =>
  createHash('sha256')
    .update(JSON.stringify({ planId: planId.toLowerCase(), eans: [...eans].sort(), collectImages }))
    .digest('hex');

const bad23505 = (error: unknown) => (error as { code?: string }).code === '23505';

export function createQueue(deps: QueueDeps) {
  const { db, schemas, authz, config } = deps;
  const S = schemas.app;

  /** Plan inputs read from `reader` (the pool, or the transaction that holds the lock). */
  async function context(
    reader: Queryable,
    person: Person,
    eans: string[],
    options: { retry: boolean }
  ): Promise<{ plan: PlanBody; rules: RulesSummary; fingerprint: string }> {
    const now = deps.now();
    const [facts, access, limits, history] = await Promise.all([
      loadProductFacts(reader, schemas, deps.directory, eans, options),
      authz.access(person.email),
      authz.limits(),
      creditHistory(reader, S),
    ]);
    const [used, budget] = await Promise.all([
      productsRequestedToday(reader, S, person.email, deps.timezone, now),
      budgetView(reader, S, limits, deps.timezone, now),
    ]);
    const input: PlanContext = {
      products: facts.products,
      user: { used, limit: access.dailyProductLimit ?? limits.defaultDailyProductLimit },
      budget: { monthly: budget.monthly, used: budget.used },
      history,
      concurrency: deps.concurrency,
    };
    const plan = buildPlan(input);
    const planned = [...plan.willRun, ...plan.reopens].map((item) => facts.places.get(item.ean) ?? {});
    const [rules, stamp] = await Promise.all([loadRules(reader, S, planned), rulesStamp(reader, S)]);
    return {
      plan,
      rules,
      fingerprint: fingerprint(plan, { eans, collectDefault: deps.collectDefault, rules, stamp }),
    };
  }

  /** The GTINs a plan input stands for (a scope is resolved once, when the plan is made). */
  async function resolve(input: PlanInput): Promise<string[]> {
    if (input.kind === 'EANS' || input.kind === 'RETRY') return input.eans;
    const eans = await resolveScope(db, schemas, deps.directory, input, config.maxProducts);
    if (eans === null) throw new EnrichmentError(400, 'SIGNALS_UNAVAILABLE');
    return eans;
  }

  const scopeOf = (input: PlanInput): Record<string, unknown> =>
    input.kind === 'EANS' ? { eans: input.eans } : input.kind === 'RETRY' ? { retryOf: input.runId } : { ...input };

  async function plan(person: Person, input: PlanInput): Promise<PlanResponse> {
    const eans = await resolve(input);
    const retryOf = input.kind === 'RETRY' ? input.runId : null;
    const computed = await context(db, person, eans, { retry: retryOf !== null });
    const now = deps.now().getTime();
    const stored: StoredPlan = {
      planId: randomUUID(),
      owner: person.email,
      expiresAt: planExpiry(now),
      eans,
      fingerprint: computed.fingerprint,
      body: computed.plan,
      rules: computed.rules,
      retryOf,
      collectDefault: deps.collectDefault,
    };
    deps.plans.put(stored, now);
    return {
      ...computed.plan,
      planId: stored.planId,
      expiresAt: new Date(stored.expiresAt).toISOString(),
      scope: scopeOf(input),
      rules: computed.rules,
      images: { collectDefault: deps.collectDefault },
      ...(retryOf ? { retryOf } : {}),
    };
  }

  async function view(reader: Queryable, id: string | number): Promise<RequestView | null> {
    const found = await reader.query(
      `SELECT id, state, collect_images, plan_id, product_eans FROM ${S}.enrichment_request WHERE id = $1`,
      [id]
    );
    const row = found.rows[0];
    if (!row) return null;
    const items = await reader.query(`SELECT ean, state FROM ${S}.work_item WHERE request_id = $1 ORDER BY id`, [id]);
    const list = items.rows.map((item) => ({ ean: String(item.ean), state: String(item.state) }));
    return {
      requestId: String(row.id),
      id: String(row.id),
      state: String(row.state),
      eans: list.length ? list.map((item) => item.ean) : ((row.product_eans as string[] | null) ?? []),
      items: list,
      collectImages: row.collect_images === true,
      planId: row.plan_id ? String(row.plan_id) : null,
    };
  }

  /**
   * The request a key already made, when this confirmation is the same one: the same person and the same canonical
   * payload (plan id, its GTINs sorted, the effective `collectImages`). Anything else under that key is 409
   * IDEMPOTENCY_KEY_REUSED. The effective choice is the explicit value, else the images default of the plan: the one in
   * memory, or, once the plan has expired, the default stored with the request (`collect_default`). A plan id stands
   * for one GTIN set (a plan never changes), so after expiry the id and the effective choice are the whole payload.
   * Rows written before `collect_default` existed keep the earlier comparison (the explicit value only).
   */
  async function replay(
    reader: Queryable,
    key: string,
    person: Person,
    probe: { planId: string; collectImages: boolean | undefined; stored: StoredPlan | undefined }
  ): Promise<Confirmation | null> {
    const found = await reader.query(
      `SELECT id, lower(requested_by) AS owner, plan_id::text AS plan_id, collect_images, collect_default, payload_hash
       FROM ${S}.enrichment_request WHERE idempotency_key = $1`,
      [key]
    );
    const row = found.rows[0];
    if (!row) return null;
    const reused = () => new EnrichmentError(409, 'IDEMPOTENCY_KEY_REUSED');
    if (String(row.owner) !== person.email) throw reused();
    const samePlan = String(row.plan_id ?? '').toLowerCase() === probe.planId.toLowerCase();
    const { stored } = probe;
    const storedDefault = typeof row.collect_default === 'boolean' ? row.collect_default : undefined;
    const fallback = stored?.collectDefault ?? storedDefault;
    const effective = probe.collectImages ?? fallback;
    let same: boolean;
    if (stored && typeof row.payload_hash === 'string') {
      same = row.payload_hash === payloadHash(probe.planId, stored.eans, effective ?? stored.collectDefault);
    } else if (effective !== undefined) {
      same = samePlan && row.collect_images === effective;
    } else {
      // an old row (no stored default) and no plan in memory: only an explicit choice can be compared
      same = samePlan;
    }
    if (!same) throw reused();
    const request = await view(reader, String(row.id));
    return request ? { status: 200, body: { ...request, replayed: true } } : null;
  }

  async function staleConflict(eans: string[], changes: PlanChange[]): Promise<Record<string, unknown>> {
    const latest = await db
      .query(
        // audit_event.id in the ORDER BY: the number, not the text output column of the same name
        `SELECT id::text AS id, actor, created_at FROM ${S}.audit_event
         WHERE event_type = 'ENRICHMENT_REQUESTED' AND product_ean = ANY($1::text[])
         ORDER BY audit_event.id DESC LIMIT 1`,
        [eans]
      )
      .then((result) => result.rows[0] as Row | undefined)
      .catch(() => undefined);
    return {
      conflict: {
        latestEventId: latest ? String(latest.id) : null,
        by: latest ? String(latest.actor) : null,
        at: latest?.created_at instanceof Date ? latest.created_at.toISOString() : null,
        changes,
      },
    };
  }

  const stale = async (stored: StoredPlan | null, changes: PlanChange[]) =>
    new EnrichmentError(409, 'PLAN_STALE', await staleConflict(stored?.eans ?? [], changes));

  /** Why a plan with nothing to run has nothing: the limit, the budget, or simply nothing to do. */
  function nothingToRun(plan: PlanBody): EnrichmentError {
    const reasons = new Set(plan.skipped.map((skip) => skip.reason));
    if (reasons.has('USER_LIMIT')) return new EnrichmentError(403, 'USER_LIMIT');
    if (reasons.has('BUDGET')) return new EnrichmentError(403, 'BUDGET_EXCEEDED');
    return new EnrichmentError(422, 'NOTHING_TO_RUN');
  }

  async function confirm(person: Person, body: unknown): Promise<Confirmation> {
    const parsed = ConfirmBody.safeParse(body);
    if (!parsed.success) throw new EnrichmentError(400, 'INVALID_PLAN');
    const { planId, idempotencyKey } = parsed.data;
    if (config.jobId === null) throw new EnrichmentError(503, 'ENRICHMENT_DISABLED');

    const stored = deps.plans.get(planId, person.email, deps.now().getTime());
    const probe = { planId, collectImages: parsed.data.collectImages, stored };
    // a key that was used already answers with the request it made, even when the plan has expired since; the same
    // key with another payload is refused before anything else
    const replayed = await replay(db, idempotencyKey, person, probe);
    if (replayed) return replayed;

    if (!stored) throw await stale(null, []);
    const collectImages = parsed.data.collectImages ?? stored.collectDefault;

    type Outcome =
      | { kind: 'replay'; confirmation: Confirmation }
      | { kind: 'stale'; changes: PlanChange[] }
      | { kind: 'empty'; plan: PlanBody }
      | { kind: 'created'; id: string };

    let outcome: Outcome;
    try {
      outcome = await withLock(db.pool, `${S}.enrichment-request`, async (client): Promise<Outcome> => {
        const again = await replay(client, idempotencyKey, person, probe);
        if (again) return { kind: 'replay', confirmation: again };
        const fresh = await context(client, person, stored.eans, { retry: stored.retryOf !== null });
        if (fresh.fingerprint !== stored.fingerprint) {
          return { kind: 'stale', changes: diffPlans(stored.body, fresh.plan) };
        }
        const items: PlanItem[] = [...fresh.plan.willRun, ...fresh.plan.reopens].sort(
          (a, b) => b.priority - a.priority
        );
        if (items.length === 0) return { kind: 'empty', plan: fresh.plan };
        const at = deps.now().toISOString();
        const inserted = await client.query(
          `INSERT INTO ${S}.enrichment_request
             (run_id, product_eans, requested_by, requested_by_id, requested_at, state, idempotency_key, plan_id, source,
              collect_images, priority, payload_hash, collect_default)
           VALUES (NULL, $1::text[], $2, $3, $4::timestamptz, 'QUEUED', $5, $6::uuid, 'USER', $7, $8, $9, $10) RETURNING id`,
          [
            items.map((item) => item.ean),
            person.email,
            person.id,
            at,
            idempotencyKey,
            planId,
            collectImages,
            Math.max(...items.map((item) => item.priority)),
            payloadHash(planId, stored.eans, collectImages),
            stored.collectDefault,
          ]
        );
        const id = String(inserted.rows[0]!.id);
        await client.query(
          `INSERT INTO ${S}.work_item (request_id, ean, priority, attempt, reserved_credits, created_at)
           SELECT $1, t.ean, t.priority, t.attempt, $5, $6::timestamptz
           FROM unnest($2::text[], $3::int[], $4::int[]) AS t(ean, priority, attempt)`,
          [
            id,
            items.map((item) => item.ean),
            items.map((item) => item.priority),
            items.map((item) => item.attempt),
            fresh.plan.reservation,
            at,
          ]
        );
        await client.query(
          `INSERT INTO ${S}.audit_event
             (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, request_id, created_at)
           SELECT ean, 'ENRICHMENT_REQUESTED', 'enrichment.request', NULL, $2, 'Enrichment requested in the app.', $3, $4, $2, $5::timestamptz
           FROM unnest($1::text[]) AS ean`,
          [items.map((item) => item.ean), id, person.email, person.id, at]
        );
        return { kind: 'created', id };
      });
    } catch (error) {
      // the job inserts its own items without our lock: losing that race is a stale plan, not a failure
      if (bad23505(error) && /work_item_one_open_per_ean/.test(String((error as Error).message))) {
        const fresh = await context(db, person, stored.eans, { retry: stored.retryOf !== null });
        throw await stale(stored, diffPlans(stored.body, fresh.plan));
      }
      if (bad23505(error)) {
        const raced = await replay(db, idempotencyKey, person, probe);
        if (raced) return raced;
      }
      throw error;
    }

    if (outcome.kind === 'replay') return outcome.confirmation;
    if (outcome.kind === 'stale') throw await stale(stored, outcome.changes);
    if (outcome.kind === 'empty') throw nothingToRun(outcome.plan);
    const created = await view(db, outcome.id);
    if (!created) throw new EnrichmentError(500, 'ENRICHMENT_QUEUE_FAILED');
    return { status: 202, body: created };
  }

  return { plan, confirm, view };
}

export type EnrichmentQueue = ReturnType<typeof createQueue>;
export type { PlanSkip };
