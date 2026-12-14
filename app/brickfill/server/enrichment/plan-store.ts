import type { PlanBody } from './plan';
import { PLAN_TTL_MS } from './plan';
import type { RulesSummary } from './facts';

/** A plan the person was shown, kept until they confirm it (or ten minutes pass). */
export interface StoredPlan {
  planId: string;
  /** The person it was made for, lower case. */
  owner: string;
  expiresAt: number;
  /** The GTINs the plan stands for (a scope is resolved once, here), in the order planned. */
  eans: string[];
  fingerprint: string;
  body: PlanBody;
  rules: RulesSummary;
  /** The run whose failures this plan retries, when it is a retry. */
  retryOf: string | null;
  collectDefault: boolean;
}

const MAX_PLANS = 1000;

/**
 * Plans in the memory of this instance. A plan is only a dry run: if the app restarted, or the confirmation reached
 * another instance, the plan is not found and the person is asked to review it again (409 PLAN_STALE), which costs
 * nothing. What must survive is the request itself, and that is in the database under its idempotency key.
 */
export class PlanStore {
  private readonly plans = new Map<string, StoredPlan>();

  put(plan: StoredPlan, now: number): void {
    this.evict(now);
    this.plans.set(plan.planId, plan);
  }

  /** The plan of this person that is still valid, else undefined (unknown, somebody else's, or expired). */
  get(planId: string, owner: string, now: number): StoredPlan | undefined {
    const plan = this.plans.get(planId);
    if (!plan || plan.owner !== owner || now > plan.expiresAt) return undefined;
    return plan;
  }

  private evict(now: number): void {
    for (const [id, plan] of this.plans) if (now > plan.expiresAt) this.plans.delete(id);
    while (this.plans.size >= MAX_PLANS) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
  }
}

export const planExpiry = (now: number) => now + PLAN_TTL_MS;
