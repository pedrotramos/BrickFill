/**
 * Products of the offline fixture dataset (server/dev/seed/dataset.ts: `Showcase.states`, specEan(sequence)).
 * Each spec uses its own product, so specs never depend on each other's writes.
 */
export const PRODUCTS = {
  /** Headphones awaiting review, no human change yet: edited with evidence, then approved. */
  editAndApprove: { ean: '7900000001065', title: 'Lumen Echo H6 White, Wired' },
  /** Headphones awaiting review: two sessions race on it for the 409. */
  conflict: { ean: '7900000001096' },
  /** Awaiting review: values cleared to give "To check" rows, then walked by keyboard and accepted. */
  keyboard: { ean: '7900000001102' },
  /** In review: rejected with a reason, then undone. */
  reject: { ean: '7900000001010' },
  /** In review: approved with undo available, and focus checks on the result row. */
  result: { ean: '7900000001027' },
  /** A phone of the bulk catalog, awaiting review: values cleared for the phone layout checks and the clear popover. */
  phone: { ean: '7900000000297' },
  /** Another bulk phone: the clear popover. */
  clear: { ean: '7900000000327' },
  /** Reopened, with a published version live. */
  reopened: { ean: '7900000001089' },
} as const;

/** `X-Dev-User` aliases of fixture mode: a different person per browser context. */
export const USERS = {
  reviewer: 'reviewer',
  admin: 'admin',
  requester: 'requester',
} as const;
