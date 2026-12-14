import { describe, expect, it } from 'vitest';
import { ConflictError } from './api/client';
import { cancelBatch, drawBatch, judgeProduct, readBatch, readEligibility, releaseBatch } from './batch-api';

const ID = '00000000-0000-4000-8000-000000000007';
const HASH = 'a'.repeat(64);

const batchBody = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  state: 'SAMPLING',
  categoryId: 'C-PHONES',
  size: 40,
  sampleSize: 5,
  ruleVersion: 1,
  rule: { sampleRate: 0.1, sampleMin: 5, sampleMax: 25, maxDefects: 0, maxSize: 200 },
  eligibilityHash: HASH,
  createdBy: 'rita@x.com',
  createdAt: null,
  sample: [{ ean: '1', title: 'One', subcategoryId: null, verdict: null, defectReason: null }],
  progress: { reviewed: 0, total: 1, defects: 0, maxDefects: 0 },
  locked: true,
  lockedReason: 'SAMPLE_INCOMPLETE',
  releasedBy: null,
  releasedAt: null,
  ...extra,
});

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function fake(status: number, body: unknown) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

describe('the batch calls name a category, a batch and one product: never a list of products', () => {
  it('asks the eligibility of a category (encoded)', async () => {
    const { calls, fetchImpl } = fake(200, {
      categoryId: 'C A',
      eligible: 1,
      eligibleTotal: 1,
      scanned: 1,
      truncated: false,
      maxSize: 200,
      sampleSize: 5,
      eligibilityHash: HASH,
      notEligible: [],
    });
    const eligibility = await readEligibility('C A&x', { fetchImpl });
    expect(eligibility.eligible).toBe(1);
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/review/batch/eligibility?category=C+A%26x' });
  });

  it('draws a batch with the category only: the server picks the products and the sample', async () => {
    const { calls, fetchImpl } = fake(201, { batch: batchBody() });
    const drawn = await drawBatch('C-PHONES', { fetchImpl });
    expect(drawn).toMatchObject({ kind: 'created' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/review/batch', body: { categoryId: 'C-PHONES' } });
    expect(Object.keys(calls[0]!.body as object)).toEqual(['categoryId']);
  });

  it('says "reused" when the server continued an open batch (resume), and "empty" when nothing qualifies', async () => {
    const reused = fake(200, { batch: batchBody(), reused: true });
    expect(await drawBatch('C-PHONES', { fetchImpl: reused.fetchImpl })).toMatchObject({ kind: 'reused' });
    const empty = fake(409, { code: 'BATCH_EMPTY', error: 'none', notEligible: [{ reason: 'EXCEPTION', count: 2 }] });
    expect(await drawBatch('C-PHONES', { fetchImpl: empty.fetchImpl })).toEqual({
      kind: 'empty',
      notEligible: [{ reason: 'EXCEPTION', count: 2 }],
    });
  });

  it('reads a batch', async () => {
    const { calls, fetchImpl } = fake(200, { batch: batchBody() });
    expect((await readBatch(ID, { fetchImpl })).id).toBe(ID);
    expect(calls[0]).toMatchObject({ method: 'GET', url: `/api/review/batch/${ID}` });
  });

  it('refuses an id that is not one the server made, before any request', async () => {
    const { calls, fetchImpl } = fake(200, {});
    await expect(readBatch('../../api/me', { fetchImpl })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('records one verdict for one product; a pass carries no reason, a defect carries its reason and note', async () => {
    const pass = fake(200, { batch: batchBody() });
    await judgeProduct(ID, '7900000001065', { verdict: 'PASS' }, { fetchImpl: pass.fetchImpl });
    expect(pass.calls[0]).toMatchObject({
      method: 'PUT',
      url: `/api/review/batch/${ID}/sample/7900000001065`,
      body: { verdict: 'PASS' },
    });
    const defect = fake(200, { batch: batchBody() });
    await judgeProduct(
      ID,
      '7900000001065',
      { verdict: 'DEFECT', defectReason: 'OTHER', note: '  wrong storage  ' },
      { fetchImpl: defect.fetchImpl }
    );
    expect(defect.calls[0]!.body).toEqual({ verdict: 'DEFECT', defectReason: 'OTHER', note: 'wrong storage' });
  });

  it('cancels a batch', async () => {
    const { calls, fetchImpl } = fake(200, { batch: batchBody({ state: 'CANCELLED' }) });
    expect((await cancelBatch(ID, { fetchImpl })).state).toBe('CANCELLED');
    expect(calls[0]).toMatchObject({ method: 'POST', url: `/api/review/batch/${ID}/cancel` });
  });
});

describe('releaseBatch', () => {
  it('sends the hash the person confirmed and nothing else, and reads the approval back', async () => {
    const { calls, fetchImpl } = fake(200, {
      id: ID,
      state: 'RELEASED',
      approved: 40,
      skipped: [],
      leftOut: [],
      ruleId: `batch:${ID}@1`,
      releasedBy: 'rita@x.com',
      releasedAt: '2026-12-12T10:00:00.000Z',
    });
    const result = await releaseBatch(ID, HASH, { fetchImpl });
    expect(result).toMatchObject({ kind: 'released', approved: 40, ruleId: `batch:${ID}@1` });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `/api/review/batch/${ID}/release`,
      body: { eligibilityHash: HASH },
    });
    expect(Object.keys(calls[0]!.body as object)).toEqual(['eligibilityHash']);
  });

  it('reads BATCH_CHANGED: who dropped out and why, and the hash to confirm next', async () => {
    const { fetchImpl } = fake(409, {
      code: 'BATCH_CHANGED',
      error: 'changed',
      dropped: [
        { ean: '7', reason: 'CHANGED_SINCE_DRAWN' },
        { ean: '8', reason: 'EXCEPTION' },
      ],
      eligibilityHash: 'b'.repeat(64),
      conflict: { latestEventId: '9', by: null, at: null, changes: [] },
    });
    expect(await releaseBatch(ID, HASH, { fetchImpl })).toEqual({
      kind: 'changed',
      dropped: [
        { ean: '7', reason: 'CHANGED_SINCE_DRAWN' },
        { ean: '8', reason: 'EXCEPTION' },
      ],
      hash: 'b'.repeat(64),
    });
  });

  it('reads SAMPLE_TOO_SMALL as its own result: confirming the new list does not fix it', async () => {
    const { fetchImpl } = fake(409, {
      code: 'SAMPLE_TOO_SMALL',
      error: 'small',
      dropped: [],
      eligibilityHash: 'c'.repeat(64),
      conflict: {},
    });
    expect(await releaseBatch(ID, HASH, { fetchImpl })).toMatchObject({ kind: 'too_small', hash: 'c'.repeat(64) });
  });

  it('reads BATCH_LOCKED with its reason, and BATCH_CLOSED', async () => {
    const locked = fake(409, { code: 'BATCH_LOCKED', error: 'locked', reason: 'DEFECTS_ABOVE_LIMIT', conflict: {} });
    expect(await releaseBatch(ID, HASH, { fetchImpl: locked.fetchImpl })).toEqual({
      kind: 'locked',
      reason: 'DEFECTS_ABOVE_LIMIT',
    });
    const closed = fake(409, { code: 'BATCH_CLOSED', error: 'closed', conflict: {} });
    expect(await releaseBatch(ID, HASH, { fetchImpl: closed.fetchImpl })).toEqual({ kind: 'closed' });
  });

  it('an unreadable 409 or any other failure is an error, never a release', async () => {
    const odd = fake(409, { code: 'REVIEW_STALE', error: 'other', conflict: {} });
    await expect(releaseBatch(ID, HASH, { fetchImpl: odd.fetchImpl })).rejects.toBeInstanceOf(ConflictError);
    const forbidden = fake(403, { code: 'BATCH_DISABLED', error: 'off' });
    await expect(releaseBatch(ID, HASH, { fetchImpl: forbidden.fetchImpl })).rejects.toMatchObject({
      status: 403,
      code: 'BATCH_DISABLED',
    });
    const garbage = fake(200, { nonsense: true });
    await expect(releaseBatch(ID, HASH, { fetchImpl: garbage.fetchImpl })).rejects.toThrow();
  });

  it('refuses a hash that is not a SHA-256 before any request', async () => {
    const { calls, fetchImpl } = fake(200, {});
    await expect(releaseBatch(ID, 'nope', { fetchImpl })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
