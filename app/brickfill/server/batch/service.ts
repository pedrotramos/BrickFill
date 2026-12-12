import { randomUUID } from 'node:crypto';
import type { BlockerPolicy } from '../blockers';
import type { LockingPool, PoolClient, Queryable } from '../lakebase-lock';
import { withLock } from '../lakebase-lock';
import type { LakebaseQuery } from '../lakebase-queries';
import { currentRun } from '../review-decision';
import { lastEventOf, lastEventQuery, productKey } from '../routes/review-common';
import {
  candidateOf,
  eligibilityHashOf,
  eligibleValues,
  evaluateAll,
  reasonFor,
  reportOf,
  SCAN_LIMIT,
  type CandidateRow,
  type EligibilityContext,
  type EligibilityReport,
  type IneligibleReason,
} from './eligibility';
import type { BatchPolicy } from './policy';
import { RULE_VERSION } from './policy';
import { drawSample, sampleSize } from './sample';

/**
 * Guarded batch approval (design 4.8): the only code that writes an approval for a list of products. It never takes a
 * list from the client: the server picks the eligible products of a category, draws the sample with a seed, and
 * approves each product through the same facts the single approval asks, in its own per-product lock and
 * transaction, with an audit event that names the rule and the sample.
 */

export interface BatchDeps {
  db: Queryable & { pool: LockingPool };
  /** The app schema's name (lock keys) and its quoted SQL identifier. */
  schemaName: string;
  S: string;
  results: string;
  policy: BatchPolicy;
  blockerPolicy: BlockerPolicy;
  /** The compiled `batch_eligible` query (stand-ins before the first run). */
  eligibleQuery: () => Promise<LakebaseQuery>;
  /** Runs it on the pool, falling back to the stand-ins before the first run. */
  runEligible: (query: LakebaseQuery, values: unknown[]) => Promise<Record<string, unknown>[]>;
}

export interface Actor {
  email: string;
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isBatchId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const batchKey = (deps: BatchDeps, id: string) => `${deps.schemaName}.batch:${id}`;
const createKey = (deps: BatchDeps, categoryId: string) => `${deps.schemaName}.batch-create:${categoryId}`;
const ruleIdOf = (id: string) => `batch:${id}@${RULE_VERSION}`;

const asText = (value: unknown) => (typeof value === 'string' ? value : null);
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : asText(value));

function context(deps: BatchDeps, approver: string): EligibilityContext {
  return {
    schemas: { S: deps.S, results: deps.results },
    policy: deps.policy,
    blockerPolicy: deps.blockerPolicy,
    approver,
  };
}

/** The products of a category that have a result, as the query reads them. */
async function readCandidates(deps: BatchDeps, category: string | null, ean: string | null): Promise<CandidateRow[]> {
  const query = await deps.eligibleQuery();
  const rows = await deps.runEligible(query, eligibleValues(query, { category, ean, scanLimit: SCAN_LIMIT }));
  return rows.map(candidateOf);
}

export async function readEligibility(deps: BatchDeps, categoryId: string, approver: string) {
  const candidates = await readCandidates(deps, categoryId, null);
  const reasons = await evaluateAll(deps.db, context(deps, approver), candidates);
  return reportOf(candidates, reasons, deps.policy);
}

// --- reading a batch -------------------------------------------------------------------------------------------

interface BatchRow {
  id: string;
  category_id: string;
  created_by: string;
  created_at: unknown;
  rule: BatchPolicy;
  rule_version: number;
  seed: string;
  size: number;
  sample_size: number;
  state: 'SAMPLING' | 'BLOCKED' | 'RELEASED' | 'CANCELLED';
  eligibility_hash: string;
  released_by: string | null;
  released_at: unknown;
}

interface ItemRow {
  ean: string;
  run_id: string;
  subcategory_id: string | null;
  based_on_event_id: string | null;
  is_sample: boolean;
  sample_verdict: 'PASS' | 'DEFECT' | null;
  defect_reason: string | null;
  dropped_reason: string | null;
  decided_event_id: string | null;
  title: string | null;
}

async function loadBatch(db: Queryable, S: string, id: string): Promise<BatchRow | undefined> {
  const found = await db.query(
    `SELECT id::text AS id, category_scope->>'categoryId' AS category_id, created_by, created_at, rule_json AS rule,
            rule_version, seed, size, sample_size, state, eligibility_hash, released_by, released_at
     FROM ${S}.batch_approval WHERE id = $1::uuid`,
    [id]
  );
  const row = found.rows[0];
  return row ? (row as unknown as BatchRow) : undefined;
}

async function loadItems(db: Queryable, deps: BatchDeps, id: string): Promise<ItemRow[]> {
  const found = await db
    .query(
      `SELECT i.ean, i.run_id, i.subcategory_id, i.based_on_event_id::text AS based_on_event_id, i.is_sample,
            i.sample_verdict, i.defect_reason, i.dropped_reason, i.decided_event_id::text AS decided_event_id,
            (SELECT s.generated_title FROM ${deps.results}.product_enrichment s WHERE s.ean = i.ean) AS title
     FROM ${deps.S}.batch_approval_item i WHERE i.batch_id = $1::uuid ORDER BY i.ean`,
      [id]
    )
    .catch(async () => {
      // before the first enrichment run the results table does not exist: the title is then unknown
      return db.query(
        `SELECT i.ean, i.run_id, i.subcategory_id, i.based_on_event_id::text AS based_on_event_id, i.is_sample,
              i.sample_verdict, i.defect_reason, i.dropped_reason, i.decided_event_id::text AS decided_event_id,
              NULL::text AS title
       FROM ${deps.S}.batch_approval_item i WHERE i.batch_id = $1::uuid ORDER BY i.ean`,
        [id]
      );
    });
  return found.rows as unknown as ItemRow[];
}

export interface BatchDto {
  id: string;
  state: BatchRow['state'];
  categoryId: string;
  size: number;
  sampleSize: number;
  seed: string;
  ruleVersion: number;
  rule: BatchPolicy;
  eligibilityHash: string;
  createdBy: string;
  createdAt: string | null;
  sample: {
    ean: string;
    title: string | null;
    subcategoryId: string | null;
    verdict: 'PASS' | 'DEFECT' | null;
    defectReason: string | null;
  }[];
  progress: { reviewed: number; total: number; defects: number; maxDefects: number };
  locked: boolean;
  lockedReason: 'SAMPLE_INCOMPLETE' | 'DEFECTS_ABOVE_LIMIT' | 'SAMPLE_TOO_SMALL' | 'CANCELLED' | null;
  releasedBy: string | null;
  releasedAt: string | null;
}

/** What stands between the batch and its release, from the verdicts alone (the recomputation happens at release). */
export function lockOf(
  batch: Pick<BatchRow, 'state' | 'rule'>,
  items: Pick<ItemRow, 'is_sample' | 'sample_verdict' | 'dropped_reason' | 'decided_event_id'>[],
  policy: BatchPolicy
) {
  const live = items.filter((item) => item.dropped_reason === null);
  const sample = live.filter((item) => item.is_sample);
  const reviewed = sample.filter((item) => item.sample_verdict !== null).length;
  const defects = sample.filter((item) => item.sample_verdict === 'DEFECT').length;
  const maxDefects = Number(batch.rule?.maxDefects ?? policy.maxDefects);
  const required = sampleSize(live.length, { ...policy, ...(batch.rule ?? {}) });
  let reason: BatchDto['lockedReason'] = null;
  if (batch.state === 'CANCELLED') reason = 'CANCELLED';
  else if (batch.state === 'RELEASED') reason = null;
  else if (defects > maxDefects) reason = 'DEFECTS_ABOVE_LIMIT';
  else if (sample.length < required) reason = 'SAMPLE_TOO_SMALL';
  else if (reviewed < sample.length) reason = 'SAMPLE_INCOMPLETE';
  return { reviewed, defects, maxDefects, total: sample.length, reason, live: live.length };
}

export async function toDto(db: Queryable, deps: BatchDeps, batch: BatchRow): Promise<BatchDto> {
  const items = await loadItems(db, deps, batch.id);
  const lock = lockOf(batch, items, deps.policy);
  return {
    id: batch.id,
    state: batch.state,
    categoryId: batch.category_id,
    size: lock.live,
    sampleSize: Number(batch.sample_size),
    seed: batch.seed,
    ruleVersion: Number(batch.rule_version),
    rule: batch.rule,
    eligibilityHash: batch.eligibility_hash,
    createdBy: batch.created_by,
    createdAt: iso(batch.created_at),
    sample: items
      .filter((item) => item.is_sample && item.dropped_reason === null)
      .map((item) => ({
        ean: item.ean,
        title: item.title,
        subcategoryId: item.subcategory_id,
        verdict: item.sample_verdict,
        defectReason: item.defect_reason,
      })),
    progress: { reviewed: lock.reviewed, total: lock.total, defects: lock.defects, maxDefects: lock.maxDefects },
    locked: lock.reason !== null,
    lockedReason: lock.reason,
    releasedBy: batch.released_by,
    releasedAt: iso(batch.released_at),
  };
}

/** The latest audit event across the products of the batch, for the 409 bodies (`conflict.latestEventId`). */
export async function conflictOf(db: Queryable, deps: BatchDeps, id: string) {
  const found = await db.query(
    `SELECT MAX(e.id)::text AS latest FROM ${deps.S}.audit_event e
     WHERE e.product_ean IN (SELECT ean FROM ${deps.S}.batch_approval_item WHERE batch_id = $1::uuid)`,
    [id]
  );
  return { latestEventId: asText(found.rows[0]?.latest), by: null, at: null, changes: [] as unknown[] };
}

export async function getBatch(deps: BatchDeps, id: string) {
  const batch = await loadBatch(deps.db, deps.S, id);
  return batch ? await toDto(deps.db, deps, batch) : undefined;
}

// --- creating --------------------------------------------------------------------------------------------------

export type CreateResult =
  | { kind: 'created' | 'reused'; batch: BatchDto }
  | { kind: 'empty'; report: EligibilityReport };

export async function createBatch(deps: BatchDeps, actor: Actor, categoryId: string): Promise<CreateResult> {
  return withLock(deps.db.pool, createKey(deps, categoryId), async (client) => {
    const report = await readEligibility(deps, categoryId, actor.email);
    if (!report.eligible.length) return { kind: 'empty' as const, report };
    // an open batch of the same category over the same products is the one to continue
    const open = await client.query(
      `SELECT id::text AS id, created_by, eligibility_hash FROM ${deps.S}.batch_approval
       WHERE category_scope->>'categoryId' = $1 AND state IN ('SAMPLING', 'BLOCKED') ORDER BY created_at DESC`,
      [categoryId]
    );
    const same = open.rows.find((row) => row.eligibility_hash === report.hash);
    if (same) {
      const batch = await loadBatch(client, deps.S, String(same.id));
      return { kind: 'reused' as const, batch: await toDto(client, deps, batch!) };
    }
    // the person's own earlier draw no longer describes the category
    await client.query(
      `UPDATE ${deps.S}.batch_approval SET state = 'CANCELLED'
       WHERE category_scope->>'categoryId' = $1 AND state IN ('SAMPLING', 'BLOCKED') AND created_by = $2`,
      [categoryId, actor.email]
    );
    const id = randomUUID();
    const k = report.sampleSize;
    const sample = new Set(
      drawSample(
        report.eligible.map((item) => ({ ean: item.ean, stratum: item.subcategoryId ?? '' })),
        id,
        k
      )
    );
    await client.query(
      `INSERT INTO ${deps.S}.batch_approval
         (id, category_scope, created_by, rule_json, rule_version, seed, size, sample_size, state, eligibility_hash)
       VALUES ($1::uuid, $2::jsonb, $3, $4::jsonb, $5, $1::text, $6, $7, 'SAMPLING', $8)`,
      [
        id,
        JSON.stringify({ categoryId }),
        actor.email,
        JSON.stringify(deps.policy),
        RULE_VERSION,
        report.eligible.length,
        sample.size,
        report.hash,
      ]
    );
    for (const item of report.eligible) {
      await client.query(
        `INSERT INTO ${deps.S}.batch_approval_item (batch_id, ean, run_id, subcategory_id, based_on_event_id, is_sample)
         VALUES ($1::uuid, $2, $3, $4, $5::bigint, $6)`,
        [id, item.ean, item.runId, item.subcategoryId, item.lastEventId, sample.has(item.ean)]
      );
    }
    const batch = await loadBatch(client, deps.S, id);
    return { kind: 'created' as const, batch: await toDto(client, deps, batch!) };
  });
}

// --- judging the sample ----------------------------------------------------------------------------------------

export interface VerdictInput {
  verdict: 'PASS' | 'DEFECT';
  defectReason?: string;
  note?: string;
  suggestRule?: { scope: 'ATTRIBUTE' | 'SUBCATEGORY' | 'CATEGORY'; attribute?: string };
}

export type VerdictResult =
  | { kind: 'ok'; batch: BatchDto }
  | { kind: 'not_found' | 'closed' | 'not_in_sample' | 'invalid' };

async function nextStateAfterVerdict(client: Queryable, deps: BatchDeps, batch: BatchRow) {
  const items = await loadItems(client, deps, batch.id);
  const lock = lockOf({ state: 'SAMPLING', rule: batch.rule }, items, deps.policy);
  return lock.defects > lock.maxDefects ? 'BLOCKED' : 'SAMPLING';
}

export async function recordVerdict(
  deps: BatchDeps,
  actor: Actor,
  id: string,
  ean: string,
  input: VerdictInput
): Promise<VerdictResult> {
  return withLock(deps.db.pool, batchKey(deps, id), async (client): Promise<VerdictResult> => {
    const batch = await loadBatch(client, deps.S, id);
    if (!batch) return { kind: 'not_found' };
    if (batch.state === 'RELEASED' || batch.state === 'CANCELLED') return { kind: 'closed' };
    const item = (
      await client.query(
        `SELECT is_sample, dropped_reason, run_id FROM ${deps.S}.batch_approval_item WHERE batch_id = $1::uuid AND ean = $2`,
        [id, ean]
      )
    ).rows[0];
    if (!item || item.is_sample !== true || item.dropped_reason !== null) return { kind: 'not_in_sample' };
    const defect = input.verdict === 'DEFECT';
    // a suggested rule is written like the one of a rejection (design 2.6): in the same transaction as the verdict
    let eventId: string | null = null;
    if (defect && input.suggestRule && input.defectReason) {
      const written = await suggestRule(client, deps, actor, ean, String(item.run_id), input, id);
      if (written === 'invalid') return { kind: 'invalid' };
      eventId = written;
    }
    await client.query(
      `UPDATE ${deps.S}.batch_approval_item
       SET sample_verdict = $3, defect_reason = $4, verdict_by = $5, verdict_at = NOW(),
           based_on_event_id = COALESCE($6::bigint, based_on_event_id)
       WHERE batch_id = $1::uuid AND ean = $2`,
      [id, ean, input.verdict, defect ? input.defectReason : null, actor.email, eventId]
    );
    const state = await nextStateAfterVerdict(client, deps, batch);
    // the suggestion wrote an audit event for the product: the batch is based on it too, so it is not a "change"
    const items = await loadItems(client, deps, id);
    const hash = eligibilityHashOf(
      items
        .filter((row) => row.dropped_reason === null)
        .map((row) => ({ ean: row.ean, runId: row.run_id, lastEventId: row.based_on_event_id }))
    );
    await client.query(`UPDATE ${deps.S}.batch_approval SET state = $2, eligibility_hash = $3 WHERE id = $1::uuid`, [
      id,
      state,
      hash,
    ]);
    return { kind: 'ok', batch: await toDto(client, deps, (await loadBatch(client, deps.S, id))!) };
  });
}

async function suggestRule(
  client: Queryable,
  deps: BatchDeps,
  actor: Actor,
  ean: string,
  runId: string,
  input: VerdictInput,
  batchId: string
): Promise<string | 'invalid'> {
  const scope = input.suggestRule!;
  const product = await client.query(
    `SELECT category_id, subcategory_id FROM ${deps.results}.product_enrichment WHERE ean = $1`,
    [ean]
  );
  const scopeId = product.rows[0]?.[scope.scope === 'CATEGORY' ? 'category_id' : 'subcategory_id'];
  const attribute = scope.scope === 'ATTRIBUTE' ? scope.attribute : undefined;
  const attributeExists =
    attribute === undefined
      ? false
      : (
          await client.query(
            `SELECT 1 FROM ${deps.results}.product_attribute WHERE ean = $1 AND run_id = $2 AND attribute_code = $3 LIMIT 1`,
            [ean, runId, attribute]
          )
        ).rows.length > 0;
  if (typeof scopeId !== 'string' || (scope.scope === 'ATTRIBUTE' && !attributeExists)) return 'invalid';
  const suggestion = await client.query(
    `INSERT INTO ${deps.S}.rule_suggestion (scope, scope_id, attribute_id, reason_code, example_eans, created_by)
     VALUES ($1, $2, $3, $4, ARRAY[$5::text], $6)
     ON CONFLICT (scope, scope_id, COALESCE(attribute_id, ''), reason_code) WHERE status = 'OPEN'
     DO UPDATE SET
       example_eans = CASE WHEN $5::text = ANY (${deps.S}.rule_suggestion.example_eans)
                           THEN ${deps.S}.rule_suggestion.example_eans
                           ELSE ${deps.S}.rule_suggestion.example_eans || $5::text END,
       updated_by = $6, updated_at = NOW()
     RETURNING id::text AS id`,
    [scope.scope, scopeId, attribute ?? null, input.defectReason, ean, actor.email]
  );
  const suggestionId = String(suggestion.rows[0]?.id);
  const event = await client.query(
    `INSERT INTO ${deps.S}.audit_event
       (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, reason_code, rule_id,
        object_kind, object_id, run_id)
     VALUES ($1, 'RULE_SUGGESTED', 'rule.suggestion', NULL, $2, $3, $4, $5, $6, $7, 'RULE_SUGGESTION', $8, $9)
     RETURNING id::text AS id`,
    [
      ean,
      scope.scope,
      input.note ?? `Defect in batch ${batchId}`,
      actor.email,
      actor.id,
      input.defectReason,
      `suggestion:${suggestionId}`,
      suggestionId,
      runId,
    ]
  );
  return String(event.rows[0]?.id);
}

// --- cancelling ------------------------------------------------------------------------------------------------

export type CancelResult = { kind: 'ok'; batch: BatchDto } | { kind: 'not_found' | 'closed' };

export async function cancelBatch(deps: BatchDeps, id: string): Promise<CancelResult> {
  return withLock(deps.db.pool, batchKey(deps, id), async (client): Promise<CancelResult> => {
    const batch = await loadBatch(client, deps.S, id);
    if (!batch) return { kind: 'not_found' };
    if (batch.state === 'RELEASED') return { kind: 'closed' };
    if (batch.state !== 'CANCELLED') {
      await client.query(`UPDATE ${deps.S}.batch_approval SET state = 'CANCELLED' WHERE id = $1::uuid`, [id]);
    }
    return { kind: 'ok', batch: await toDto(client, deps, (await loadBatch(client, deps.S, id))!) };
  });
}

// --- releasing -------------------------------------------------------------------------------------------------

export interface Released {
  id: string;
  state: 'RELEASED';
  approved: number;
  skipped: { ean: string; reason: IneligibleReason }[];
  ruleId: string;
  releasedBy: string | null;
  releasedAt: string | null;
  alreadyReleased?: true;
}

export type ReleaseResult =
  | { kind: 'released'; result: Released }
  | { kind: 'not_found' | 'closed' }
  | { kind: 'locked'; reason: NonNullable<BatchDto['lockedReason']> }
  | { kind: 'changed' | 'too_small'; dropped: { ean: string; reason: IneligibleReason }[]; hash: string };

type Outcome = { reason: IneligibleReason } | { approved: true };

/** One transaction per product, on the connection that holds the batch lock. */
const onClient = (client: PoolClient): LockingPool => ({
  connect: async () => ({ query: (text, params) => client.query(text, params), release: () => undefined }),
});

async function releasedSummary(
  db: Queryable,
  deps: BatchDeps,
  batch: BatchRow,
  alreadyReleased: boolean
): Promise<Released> {
  const done = await db.query(
    `SELECT COUNT(*)::int AS n FROM ${deps.S}.batch_approval_item WHERE batch_id = $1::uuid AND decided_event_id IS NOT NULL`,
    [batch.id]
  );
  const skipped = await db.query(
    `SELECT ean, dropped_reason FROM ${deps.S}.batch_approval_item
     WHERE batch_id = $1::uuid AND dropped_reason IS NOT NULL AND decided_event_id IS NULL ORDER BY ean`,
    [batch.id]
  );
  return {
    id: batch.id,
    state: 'RELEASED',
    approved: Number(done.rows[0]?.n ?? 0),
    skipped: skipped.rows.map((row) => ({
      ean: String(row.ean),
      reason: String(row.dropped_reason) as IneligibleReason,
    })),
    ruleId: ruleIdOf(batch.id),
    releasedBy: batch.released_by,
    releasedAt: iso(batch.released_at),
    ...(alreadyReleased ? { alreadyReleased: true as const } : {}),
  };
}

export async function releaseBatch(
  deps: BatchDeps,
  actor: Actor,
  id: string,
  confirmedHash: string
): Promise<ReleaseResult> {
  const client = await deps.db.pool.connect();
  const key = batchKey(deps, id);
  // a session lock, so the whole release (and every product transaction in it) is one critical section per batch
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try {
    return await releaseLocked(deps, client, actor, id, confirmedHash);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => undefined);
    client.release();
  }
}

async function releaseLocked(
  deps: BatchDeps,
  client: PoolClient,
  actor: Actor,
  id: string,
  confirmedHash: string
): Promise<ReleaseResult> {
  const batch = await loadBatch(client, deps.S, id);
  if (!batch) return { kind: 'not_found' };
  if (batch.state === 'RELEASED') return { kind: 'released', result: await releasedSummary(client, deps, batch, true) };
  if (batch.state === 'CANCELLED') return { kind: 'closed' };
  let items = await loadItems(client, deps, id);
  const lock = lockOf(batch, items, deps.policy);
  if (lock.reason === 'DEFECTS_ABOVE_LIMIT' || lock.reason === 'SAMPLE_INCOMPLETE') {
    return { kind: 'locked', reason: lock.reason };
  }

  // 1. recompute who is still eligible: what dropped out leaves the batch and stays in the review queue
  const pending = items.filter((item) => item.dropped_reason === null && item.decided_event_id === null);
  const candidates = await readCandidates(deps, (batch.category_id as string | null) ?? null, null);
  const byEan = new Map(candidates.map((candidate) => [candidate.ean, candidate]));
  const dropped: { ean: string; reason: IneligibleReason }[] = [];
  const checked = pending.map((item) => byEan.get(item.ean));
  const reasons = await evaluateAll(
    deps.db,
    context(deps, actor.email),
    checked.map((candidate, index) => candidate ?? blank(pending[index]!))
  );
  pending.forEach((item, index) => {
    const candidate = checked[index];
    let reason = reasons[index];
    if (!reason && candidate && candidate.runId !== item.run_id) reason = 'RESULT_CHANGED';
    if (!reason && candidate && candidate.lastEventId !== item.based_on_event_id) reason = 'CHANGED_SINCE_DRAWN';
    if (reason) dropped.push({ ean: item.ean, reason });
  });
  if (dropped.length) {
    for (const drop of dropped) {
      await client.query(
        `UPDATE ${deps.S}.batch_approval_item SET dropped_reason = $3 WHERE batch_id = $1::uuid AND ean = $2`,
        [id, drop.ean, drop.reason]
      );
    }
    items = await loadItems(client, deps, id);
  }
  const live = items.filter((item) => item.dropped_reason === null);
  const hash = eligibilityHashOf(
    live.map((item) => ({ ean: item.ean, runId: item.run_id, lastEventId: item.based_on_event_id }))
  );
  const after = lockOf(batch, items, deps.policy);
  if (dropped.length || hash !== batch.eligibility_hash) {
    await client.query(`UPDATE ${deps.S}.batch_approval SET size = $2, eligibility_hash = $3 WHERE id = $1::uuid`, [
      id,
      live.length,
      hash,
    ]);
  }
  // the sample has to keep covering what is left (a dropped sample product is a sample product less)
  if (after.reason === 'SAMPLE_TOO_SMALL') return { kind: 'too_small', dropped, hash };
  if (dropped.length || confirmedHash !== hash) return { kind: 'changed', dropped, hash };

  // 2. approve each product on its own: its lock, the same guards again, one audit event
  const sampleIds = items
    .filter((item) => item.is_sample && item.dropped_reason === null)
    .map((item) => item.ean)
    .sort();
  const skipped: { ean: string; reason: IneligibleReason }[] = [];
  for (const item of live.filter((row) => row.decided_event_id === null)) {
    const outcome = await withLock(
      onClient(client),
      productKey(deps.schemaName, item.ean),
      async (tx): Promise<Outcome> => {
        const [candidate] = (await tx.query(...(await eligibleStatement(deps, item.ean)))).rows.map(candidateOf);
        if (!candidate) return { reason: 'NOT_AWAITING_REVIEW' as IneligibleReason };
        const reason = await reasonFor(tx, context(deps, actor.email), candidate);
        if (reason) return { reason };
        if (candidate.runId !== item.run_id) return { reason: 'RESULT_CHANGED' as IneligibleReason };
        const latest = lastEventOf((await tx.query(lastEventQuery(deps.S), [item.ean])).rows);
        if (latest !== item.based_on_event_id) return { reason: 'CHANGED_SINCE_DRAWN' as IneligibleReason };
        const run = await currentRun(tx, deps.results, item.ean);
        const previous = (
          await tx.query(`SELECT status FROM ${deps.S}.product_review WHERE product_ean = $1`, [item.ean])
        ).rows[0]?.status;
        await tx.query(
          `INSERT INTO ${deps.S}.product_review
           (product_ean, status, assignee, notes, updated_by, updated_at, run_id, decided_via, batch_id)
         VALUES ($1, 'APPROVED', $2, '', $2, NOW(), $3, 'BATCH', $4::uuid)
         ON CONFLICT (product_ean) DO UPDATE SET
           status = EXCLUDED.status, assignee = EXCLUDED.assignee, notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by, updated_at = NOW(), run_id = EXCLUDED.run_id,
           decided_via = EXCLUDED.decided_via, batch_id = EXCLUDED.batch_id`,
          [item.ean, actor.email, run?.runId ?? null, id]
        );
        const event = await tx.query(
          `INSERT INTO ${deps.S}.audit_event
           (product_ean, event_type, field_key, before_value, after_value, reason, actor, actor_id, rule_id, sample_ids, run_id)
         VALUES ($1, 'REVIEW_UPDATED', 'review.status', $2, 'APPROVED', $3, $4, $5, $6, $7::text[], $8)
         RETURNING id::text AS id`,
          [
            item.ean,
            typeof previous === 'string' ? previous : null,
            `Approved in batch ${id}`,
            actor.email,
            actor.id,
            ruleIdOf(id),
            sampleIds,
            run?.runId ?? null,
          ]
        );
        await tx.query(
          `UPDATE ${deps.S}.batch_approval_item SET decided_event_id = $3::bigint WHERE batch_id = $1::uuid AND ean = $2`,
          [id, item.ean, String(event.rows[0]?.id)]
        );
        return { approved: true };
      }
    );
    if (!('approved' in outcome)) {
      skipped.push({ ean: item.ean, reason: outcome.reason });
      await client.query(
        `UPDATE ${deps.S}.batch_approval_item SET dropped_reason = $3 WHERE batch_id = $1::uuid AND ean = $2`,
        [id, item.ean, outcome.reason]
      );
    }
  }
  const approvedCount = (
    await client.query(
      `SELECT COUNT(*)::int AS n FROM ${deps.S}.batch_approval_item WHERE batch_id = $1::uuid AND decided_event_id IS NOT NULL`,
      [id]
    )
  ).rows[0]?.n;
  if (!Number(approvedCount)) return { kind: 'changed', dropped: skipped, hash };
  await client.query(
    `UPDATE ${deps.S}.batch_approval SET state = 'RELEASED', released_by = $2, released_at = NOW() WHERE id = $1::uuid`,
    [id, actor.email]
  );
  return {
    kind: 'released',
    result: await releasedSummary(client, deps, (await loadBatch(client, deps.S, id))!, false),
  };
}

/** Placeholder candidate for a product the query no longer returns (inactive, removed): it is simply not eligible. */
const blank = (item: ItemRow): CandidateRow => ({
  ean: item.ean,
  title: null,
  subcategoryId: item.subcategory_id,
  state: 'MISSING',
  runId: item.run_id,
  exceptionCode: null,
  issueCount: 0,
  lastEventId: null,
});

async function eligibleStatement(deps: BatchDeps, ean: string): Promise<[string, unknown[]]> {
  const query = await deps.eligibleQuery();
  return [query.text, eligibleValues(query, { category: null, ean, scanLimit: 1 })];
}
