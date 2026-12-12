import { describe, expect, it } from 'vitest';
import { DEFAULT_BATCH_POLICY, readBatchPolicy } from './policy';
import { drawSample, sampleSize, type SampleCandidate } from './sample';

const policy = DEFAULT_BATCH_POLICY;

const candidates = (sizes: Record<string, number>): SampleCandidate[] =>
  Object.entries(sizes).flatMap(([stratum, count]) =>
    Array.from({ length: count }, (_, index) => ({ ean: `${stratum}-${String(index).padStart(3, '0')}`, stratum }))
  );
const stratumOf = (ean: string) => ean.split('-')[0];

describe('batch policy (design 4.8)', () => {
  it('defaults: 10 % sample between 5 and 25, no defect allowed, 200 products, image consistency 80', () => {
    expect(policy).toEqual({
      sampleRate: 0.1,
      sampleMin: 5,
      sampleMax: 25,
      maxDefects: 0,
      maxSize: 200,
      minImageConsistency: 80,
    });
    expect(readBatchPolicy({})).toEqual(policy);
  });

  it('reads the thresholds from the environment, clamped to what the design allows', () => {
    expect(readBatchPolicy({ BATCH_SAMPLE_RATE: '0.05', BATCH_MAX_DEFECTS: '1', BATCH_MAX_SIZE: '50' })).toMatchObject({
      sampleRate: 0.05,
      maxDefects: 1,
      maxSize: 50,
    });
    expect(readBatchPolicy({ BATCH_SAMPLE_RATE: '0.5' }).sampleRate).toBe(0.1); // above 10 %: the default
    expect(readBatchPolicy({ BATCH_SAMPLE_RATE: '0.01' }).sampleRate).toBe(0.1); // below 5 %: the default
    expect(readBatchPolicy({ BATCH_MAX_SIZE: '100000' }).maxSize).toBe(200);
    expect(readBatchPolicy({ BATCH_MAX_SIZE: '-3' }).maxSize).toBe(200);
    expect(readBatchPolicy({ BATCH_MAX_DEFECTS: 'abc' }).maxDefects).toBe(0);
    expect(readBatchPolicy({ BATCH_MIN_IMAGE_CONSISTENCY: '101' }).minImageConsistency).toBe(80);
  });
});

describe('sampleSize: k = clamp(ceil(rate x n), sampleMin, sampleMax), never above n', () => {
  it.each([
    [0, 0],
    [1, 1],
    [3, 3],
    [5, 5],
    [40, 5],
    [41, 5],
    [51, 6],
    [100, 10],
    [200, 20],
    [300, 25],
    [10_000, 25],
  ])('n = %i gives %i', (n, expected) => expect(sampleSize(n, policy)).toBe(expected));

  it('follows the configured rate', () => {
    expect(sampleSize(200, { ...policy, sampleRate: 0.05 })).toBe(10);
  });
});

describe('drawSample: stratified, seeded, reproducible', () => {
  const pool = candidates({ a: 30, b: 8, c: 2 });

  it('draws exactly k products, all different, all from the pool', () => {
    const drawn = drawSample(pool, 'batch-1', 5);
    expect(drawn).toHaveLength(5);
    expect(new Set(drawn).size).toBe(5);
    for (const ean of drawn) expect(pool.map((c) => c.ean)).toContain(ean);
  });

  it('gives the same sample for the same seed, whatever the order of the input', () => {
    const first = drawSample(pool, 'batch-1', 5);
    expect(drawSample(pool, 'batch-1', 5)).toEqual(first);
    expect(drawSample([...pool].reverse(), 'batch-1', 5)).toEqual(first);
    expect(drawSample(structuredClone(pool), 'batch-1', 5)).toEqual(first);
  });

  it('gives another sample for another seed', () => {
    const seeds = ['s1', 's2', 's3', 's4', 's5', 's6'];
    const samples = new Set(seeds.map((seed) => drawSample(pool, seed, 5).join(',')));
    expect(samples.size).toBeGreaterThan(1);
  });

  it('returns eans in ascending order, so an audit reads the same list every time', () => {
    const drawn = drawSample(pool, 'batch-1', 8);
    expect(drawn).toEqual([...drawn].sort());
  });

  it('takes at least one product of every subcategory when k allows, and more from the larger ones', () => {
    for (const seed of ['x', 'y', 'z', 'w']) {
      const drawn = drawSample(pool, seed, 6);
      const counts = new Map<string, number>();
      for (const ean of drawn) counts.set(stratumOf(ean), (counts.get(stratumOf(ean)) ?? 0) + 1);
      expect([...counts.keys()].sort()).toEqual(['a', 'b', 'c']);
      expect(counts.get('a')!).toBeGreaterThan(counts.get('b')!);
      expect(counts.get('c')!).toBeLessThanOrEqual(2); // never more than the subcategory has
    }
  });

  it('with fewer slots than subcategories, takes one product from k of them', () => {
    const many = candidates({ a: 4, b: 4, c: 4, d: 4, e: 4 });
    const drawn = drawSample(many, 'seed', 3);
    expect(drawn).toHaveLength(3);
    expect(new Set(drawn.map(stratumOf)).size).toBe(3);
  });

  it('returns everything when k reaches the pool, and nothing for an empty pool or k = 0', () => {
    const small = candidates({ a: 2, b: 1 });
    expect(drawSample(small, 's', 10)).toEqual(small.map((c) => c.ean).sort());
    expect(drawSample([], 's', 5)).toEqual([]);
    expect(drawSample(pool, 's', 0)).toEqual([]);
  });

  it('ignores a repeated product instead of sampling it twice', () => {
    const drawn = drawSample([...pool, ...pool], 'batch-1', 5);
    expect(new Set(drawn).size).toBe(drawn.length);
  });
});
