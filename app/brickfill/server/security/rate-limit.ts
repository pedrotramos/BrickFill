import type { Request, RequestHandler } from 'express';
import { sendError } from '../http-errors';

export type LimitClass = 'read' | 'write' | 'enrich' | 'upload';

/** Requests per minute per user and class (design 5.4, S4b). */
export const LIMITS: Record<LimitClass, number> = { read: 300, write: 60, enrich: 10, upload: 20 };

const WINDOW_MS = 60_000;
const UPLOAD_ROUTE = /^\/api\/products\/[^/]+\/attributes\/[^/]+\/evidence-files\/?$/;

/** The class of a request, or undefined when it is not limited (the page, its assets, the health probe). */
export function classify(method: string, path: string): LimitClass | undefined {
  if (!path.startsWith('/api/')) return undefined;
  if (method === 'GET' || method === 'HEAD') return 'read';
  if (method === 'POST' && UPLOAD_ROUTE.test(path)) return 'upload';
  if (method === 'POST' && /^\/api\/enrichment\/requests\/?$/.test(path)) return 'enrich';
  return 'write';
}

interface Bucket {
  tokens: number;
  updated: number;
}

export interface TakeResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** In-memory token buckets: the burst is the per-minute limit, refilled continuously. One instance per process. */
export class TokenBuckets {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly sweepEvery: number;
  private calls = 0;

  constructor(options: { now?: () => number; sweepEvery?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.sweepEvery = options.sweepEvery ?? 1000;
  }

  take(user: string, limitClass: LimitClass): TakeResult {
    const now = this.now();
    if (++this.calls % this.sweepEvery === 0) this.sweep(now);
    const limit = LIMITS[limitClass];
    const key = `${limitClass}\u0000${user}`;
    const bucket = this.buckets.get(key) ?? { tokens: limit, updated: now };
    bucket.tokens = Math.min(limit, bucket.tokens + ((now - bucket.updated) * limit) / WINDOW_MS);
    bucket.updated = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const retryAfterSeconds = Math.max(1, Math.ceil(((1 - bucket.tokens) * WINDOW_MS) / limit / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  size(): number {
    return this.buckets.size;
  }

  /** Drops buckets that refilled completely: they are indistinguishable from a user never seen. */
  private sweep(now: number) {
    for (const [key, bucket] of this.buckets) {
      const limit = LIMITS[key.slice(0, key.indexOf('\u0000')) as LimitClass];
      if (bucket.tokens + ((now - bucket.updated) * limit) / WINDOW_MS >= limit) this.buckets.delete(key);
    }
  }
}

/**
 * Who a request counts as, before the identity is read: the forwarded e-mail the Apps proxy sets, else the address.
 * It never reads any other client header.
 */
export function limiterKey(req: Pick<Request, 'header' | 'ip'>): string {
  return req.header('x-forwarded-email')?.trim().toLowerCase() || `ip:${req.ip ?? 'unknown'}`;
}

/** Replaces how a request is told apart; undefined falls through to {@link limiterKey}. Set only by development code. */
export type LimiterKeyOverride = (req: Pick<Request, 'header' | 'ip'>) => string | undefined;

let keyOverride: LimiterKeyOverride | undefined;

/** The one seam for fixture mode (server/dev): production never calls it, so the production key is always limiterKey. */
export function overrideLimiterKey(override: LimiterKeyOverride | undefined): void {
  keyOverride = override;
}

/** 429 RATE_LIMITED with Retry-After, counted per signed-in user (the address when nobody is identified). */
export function rateLimit(options: { now?: () => number; sweepEvery?: number } = {}): RequestHandler {
  const buckets = new TokenBuckets(options);
  return (req, res, next) => {
    const limitClass = classify(req.method, req.path);
    if (!limitClass) return next();
    const user = keyOverride?.(req) ?? limiterKey(req);
    const result = buckets.take(user, limitClass);
    if (result.allowed) return next();
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    sendError(res, 429, 'RATE_LIMITED');
  };
}
