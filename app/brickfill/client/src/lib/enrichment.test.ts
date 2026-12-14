import { describe, expect, it } from 'vitest';
import {
  EnrichmentRequestsSchema,
  finishedSince,
  isOpen,
  openEans,
  shouldPoll,
  type EnrichmentRequest,
} from './enrichment';

const request = (id: string, state: EnrichmentRequest['state'], eans: string[]): EnrichmentRequest => ({
  id,
  runId: `run-${id}`,
  eans,
  requestedBy: 'a@example.com',
  requestedAt: null,
  state,
  runUrl: null,
  message: null,
});

describe('enrichment requests', () => {
  it('treats queued and running requests as open', () => {
    expect(isOpen(request('1', 'QUEUED', []))).toBe(true);
    expect(isOpen(request('1', 'RUNNING', []))).toBe(true);
    expect(isOpen(request('1', 'SUCCEEDED', []))).toBe(false);
    expect(isOpen(request('1', 'FAILED', []))).toBe(false);
  });

  it('lists the products of the open requests only', () => {
    const list = [
      request('1', 'RUNNING', ['a', 'b']),
      request('2', 'SUCCEEDED', ['c']),
      request('3', 'QUEUED', ['b', 'd']),
    ];
    expect([...openEans(list)].sort()).toEqual(['a', 'b', 'd']);
  });

  it('reports a request once, when it goes from open to finished', () => {
    const before = [request('1', 'RUNNING', ['a']), request('2', 'SUCCEEDED', ['b'])];
    const after = [request('1', 'SUCCEEDED', ['a']), request('2', 'SUCCEEDED', ['b'])];
    expect(finishedSince(before, after).map((item) => item.id)).toEqual(['1']);
    expect(finishedSince(after, after)).toEqual([]);
  });
});

describe('the list of requests', () => {
  const row = {
    id: '41',
    runId: null,
    eans: ['7900000000001'],
    requestedBy: 'rui@example.com',
    requestedAt: '2026-12-12T09:00:00.000Z',
    state: 'CANCELLED',
    source: 'USER',
    counts: { total: 1, queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 1 },
    runUrl: null,
    message: null,
  };

  it('reads what GET /api/enrichment/requests answers, including a cancelled request and fields it does not know', () => {
    const parsed = EnrichmentRequestsSchema.parse({ requests: [{ ...row, extra: true }] });
    expect(parsed.requests[0]).toMatchObject({ id: '41', state: 'CANCELLED', runId: null });
  });

  it('treats a cancelled request as finished', () => {
    expect(isOpen({ state: 'CANCELLED' })).toBe(false);
  });

  it('polls only while a request is open', () => {
    expect(shouldPoll([])).toBe(false);
    expect(shouldPoll([request('1', 'SUCCEEDED', ['a'])])).toBe(false);
    expect(shouldPoll([request('1', 'SUCCEEDED', ['a']), request('2', 'QUEUED', ['b'])])).toBe(true);
  });
});
