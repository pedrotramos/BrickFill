import { createHash } from 'node:crypto';
import type { BatchPolicy } from './policy';

export interface SampleCandidate {
  ean: string;
  /** The subcategory: every one is represented in the sample when the sample is large enough. */
  stratum: string;
}

/** k = clamp(ceil(rate x n), sampleMin, sampleMax), and never more than the n products there are. */
export function sampleSize(n: number, policy: Pick<BatchPolicy, 'sampleRate' | 'sampleMin' | 'sampleMax'>): number {
  if (n <= 0) return 0;
  const wanted = Math.ceil(policy.sampleRate * n - 1e-9);
  return Math.min(n, Math.max(policy.sampleMin, Math.min(policy.sampleMax, wanted)));
}

/** A deterministic pseudo-random generator from a text seed (SHA-256 counter mode): the same seed, the same stream. */
function stream(seed: string): () => number {
  let counter = 0;
  let buffer: Buffer = Buffer.alloc(0);
  let offset = 0;
  return () => {
    if (offset + 4 > buffer.length) {
      buffer = createHash('sha256').update(`${seed}\u0000${counter}`).digest();
      counter += 1;
      offset = 0;
    }
    const value = buffer.readUInt32BE(offset);
    offset += 4;
    return value / 0x1_0000_0000;
  };
}

/** Fisher-Yates over a copy, with the seeded stream. */
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * How many of the k slots each stratum gets: one each when k allows (the strata in a seeded order when it does not),
 * the rest in proportion to size (largest remainder), never more than a stratum holds. Pure.
 */
function allocate(sizes: Map<string, number>, k: number, random: () => number): Map<string, number> {
  const names = [...sizes.keys()].sort(byText);
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const quota = new Map<string, number>();
  if (k <= names.length) {
    for (const name of shuffled(names, random).slice(0, k)) quota.set(name, 1);
    return quota;
  }
  const exact = new Map(names.map((name) => [name, (k * sizes.get(name)!) / total]));
  for (const name of names) quota.set(name, Math.min(sizes.get(name)!, Math.max(1, Math.floor(exact.get(name)!))));
  const sum = () => [...quota.values()].reduce((a, b) => a + b, 0);
  const remainder = (name: string) => exact.get(name)! - quota.get(name)!;
  while (sum() < k) {
    const open = names.filter((name) => quota.get(name)! < sizes.get(name)!);
    const next = open.sort((a, b) => remainder(b) - remainder(a) || byText(a, b))[0];
    if (next === undefined) break;
    quota.set(next, quota.get(next)! + 1);
  }
  while (sum() > k) {
    const over = names.filter((name) => quota.get(name)! > 1);
    const next = over.sort((a, b) => remainder(a) - remainder(b) || byText(b, a))[0];
    if (next === undefined) break;
    quota.set(next, quota.get(next)! - 1);
  }
  return quota;
}

/**
 * The sample of a batch: stratified by subcategory and drawn by a seeded shuffle, so the same seed over the same
 * products gives the same sample whatever the order the products arrive in (the audit can reproduce it). Returns the
 * eans in ascending order. A product listed twice counts once.
 */
export function drawSample(candidates: readonly SampleCandidate[], seed: string, k: number): string[] {
  const unique = new Map<string, string>();
  for (const candidate of candidates) if (!unique.has(candidate.ean)) unique.set(candidate.ean, candidate.stratum);
  const strata = new Map<string, string[]>();
  for (const [ean, stratum] of [...unique].sort(([a], [b]) => byText(a, b))) {
    strata.set(stratum, [...(strata.get(stratum) ?? []), ean]);
  }
  const wanted = Math.min(Math.max(0, Math.trunc(k)), unique.size);
  if (wanted === 0) return [];
  const random = stream(seed);
  const quota = allocate(new Map([...strata].map(([name, eans]) => [name, eans.length])), wanted, random);
  const drawn: string[] = [];
  for (const name of [...strata.keys()].sort(byText)) {
    const take = quota.get(name) ?? 0;
    if (take > 0) drawn.push(...shuffled(strata.get(name)!, random).slice(0, take));
  }
  return drawn.sort(byText);
}
