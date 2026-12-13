import { z } from 'zod';
import { ApiError } from './api-errors';
import { ConflictError, createApiClient } from './api/client';
import { emitBatchRefusal } from './batch-access';
import {
  BatchSchema,
  EligibilitySchema,
  LOCK_REASONS,
  NotEligibleSchema,
  parseBatchId,
  type Batch,
  type Dropped,
  type Eligibility,
  type LockReason,
  type NotEligible,
  type Verdict,
} from './batch';

/*
 * The calls of guarded batch approval. Each names a category, a batch or one product of its sample; none carries a
 * list of products, because the server alone picks them. A 409 body carries more than the shared client keeps (who
 * dropped out, the new hash), so these calls read it themselves, once, for the 409s they know.
 */

interface CallOptions {
  signal?: AbortSignal;
  /** For tests. */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

const HASH = /^[0-9a-f]{64}$/;

/** An API client that also keeps the body of the last 409, which the shared client reduces to who/when/what. */
function client(options: CallOptions) {
  let conflictBody: Record<string, unknown> = {};
  const send = options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const api = createApiClient(async (input, init) => {
    const response = await send(input, init);
    // a refusal may mean the switch or the role changed: whoever shows the screen reads the access again
    emitBatchRefusal(response.status);
    if (response.status === 409) {
      const body: unknown = await response
        .clone()
        .json()
        .catch(() => null);
      conflictBody = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    }
    return response;
  });
  return { api, body: () => conflictBody };
}

function batchPath(id: string): string {
  if (!parseBatchId(id)) throw new Error('Not a batch id');
  return `/api/review/batch/${id}`;
}

const BatchEnvelope = z.object({ batch: BatchSchema, reused: z.boolean().catch(false) });

export async function readEligibility(category: string, options: CallOptions = {}): Promise<Eligibility> {
  const query = new URLSearchParams({ category });
  return client(options).api.request(`/api/review/batch/eligibility?${query.toString()}`, EligibilitySchema, {
    signal: options.signal,
    fallbackKey: 'errors:BATCH_FAILED',
  });
}

export type Drawn = { kind: 'created' | 'reused'; batch: Batch } | { kind: 'empty'; notEligible: NotEligible[] };

/** Draws a batch of a category. The server picks the products and the sample; an open batch of the same set resumes. */
export async function drawBatch(categoryId: string, options: CallOptions = {}): Promise<Drawn> {
  const { api, body } = client(options);
  try {
    const answer = await api.request('/api/review/batch', BatchEnvelope, {
      method: 'POST',
      body: { categoryId },
      signal: options.signal,
      fallbackKey: 'errors:BATCH_FAILED',
    });
    return { kind: answer.reused ? 'reused' : 'created', batch: answer.batch };
  } catch (error) {
    if (error instanceof ConflictError && error.code === 'BATCH_EMPTY') {
      const reasons = z.array(NotEligibleSchema).catch([]).parse(body().notEligible);
      return { kind: 'empty', notEligible: reasons };
    }
    throw error;
  }
}

export async function readBatch(id: string, options: CallOptions = {}): Promise<Batch> {
  const answer = await client(options).api.request(batchPath(id), z.object({ batch: BatchSchema }), {
    signal: options.signal,
    fallbackKey: 'errors:BATCH_FAILED',
  });
  return answer.batch;
}

export interface VerdictInput {
  verdict: Verdict;
  defectReason?: string;
  note?: string;
}

/** One verdict for one product of the sample. A pass carries no reason; a defect carries why. */
export async function judgeProduct(
  id: string,
  ean: string,
  input: VerdictInput,
  options: CallOptions = {}
): Promise<Batch> {
  const note = input.note?.trim();
  const body =
    input.verdict === 'PASS'
      ? { verdict: 'PASS' }
      : { verdict: 'DEFECT', defectReason: input.defectReason, ...(note ? { note } : {}) };
  const answer = await client(options).api.request(
    `${batchPath(id)}/sample/${encodeURIComponent(ean)}`,
    z.object({ batch: BatchSchema }),
    { method: 'PUT', body, signal: options.signal, fallbackKey: 'errors:BATCH_FAILED' }
  );
  return answer.batch;
}

export async function cancelBatch(id: string, options: CallOptions = {}): Promise<Batch> {
  const answer = await client(options).api.request(`${batchPath(id)}/cancel`, z.object({ batch: BatchSchema }), {
    method: 'POST',
    signal: options.signal,
    fallbackKey: 'errors:BATCH_FAILED',
  });
  return answer.batch;
}

const ReleasedSchema = z.object({
  id: z.string(),
  state: z.literal('RELEASED'),
  approved: z.number(),
  leftOut: z.array(z.object({ ean: z.string(), reason: z.string() })).catch([]),
  ruleId: z.string().catch(''),
  releasedBy: z.string().nullable().catch(null),
  releasedAt: z.string().nullable().catch(null),
  alreadyReleased: z.boolean().catch(false),
});
export type Released = z.infer<typeof ReleasedSchema>;

export type ReleaseOutcome =
  | ({ kind: 'released' } & Released)
  | { kind: 'locked'; reason: LockReason }
  | { kind: 'changed' | 'too_small'; dropped: Dropped[]; hash: string }
  | { kind: 'closed' };

const DroppedSchema = z.array(z.object({ ean: z.string(), reason: z.string() })).catch([]);

/**
 * Releases the batch, confirming the hash the person saw. All or nothing: the answer is either the approval, or what
 * stood in the way, and in the last case nothing was approved.
 */
export async function releaseBatch(
  id: string,
  eligibilityHash: string,
  options: CallOptions = {}
): Promise<ReleaseOutcome> {
  if (!HASH.test(eligibilityHash)) throw new Error('Not an eligibility hash');
  const { api, body } = client(options);
  try {
    const released = await api.request(`${batchPath(id)}/release`, ReleasedSchema, {
      method: 'POST',
      body: { eligibilityHash },
      signal: options.signal,
      fallbackKey: 'errors:BATCH_FAILED',
    });
    return { kind: 'released', ...released };
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    const detail = body();
    if (error.code === 'BATCH_CLOSED') return { kind: 'closed' };
    if (error.code === 'BATCH_LOCKED') {
      const reason = LOCK_REASONS.find((value) => value === detail.reason) ?? 'SAMPLE_INCOMPLETE';
      return { kind: 'locked', reason };
    }
    if (error.code === 'BATCH_CHANGED' || error.code === 'SAMPLE_TOO_SMALL') {
      const hash =
        typeof detail.eligibilityHash === 'string' && HASH.test(detail.eligibilityHash) ? detail.eligibilityHash : null;
      if (!hash) throw new ApiError(error.message, 409, error.code);
      return {
        kind: error.code === 'BATCH_CHANGED' ? 'changed' : 'too_small',
        dropped: DroppedSchema.parse(detail.dropped),
        hash,
      };
    }
    throw error;
  }
}
