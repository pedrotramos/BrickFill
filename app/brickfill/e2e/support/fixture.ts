/**
 * Products of the offline fixture dataset (server/dev/seed/dataset.ts: `Showcase.states`, specEan(sequence)).
 * Each spec uses its own product, so specs never depend on each other's writes.
 */
export const PRODUCTS = {
  /** Headphones awaiting review, no human change yet: edited with evidence, then approved. */
  editAndApprove: { ean: '7900000001065', title: 'Lumen Echo H6 White, Wired' },
  /** Headphones awaiting review: two sessions race on it for the 409. */
  conflict: { ean: '7900000001096' },
} as const;

/** `X-Dev-User` aliases of fixture mode: a different person per browser context. */
export const USERS = {
  reviewer: 'reviewer',
  admin: 'admin',
} as const;
