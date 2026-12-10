import { describe, expect, it } from 'vitest';
import { finishedSince, isOpen, openEans, type EnrichmentRequest } from './enrichment';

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
