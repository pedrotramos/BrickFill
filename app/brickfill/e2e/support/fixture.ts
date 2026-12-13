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
  /** A bulk phone awaiting review: its Storage is CRITICAL by the contract (a unit), edited with evidence by the critical-path spec. */
  critical: { ean: '7900000000358' },
  /** A bulk phone awaiting review: two tabs edit the same value, the second keeps what it typed (409). */
  draft: { ean: '7900000000389' },
  /** A bulk phone awaiting review: two tabs edit the same value; the second one's 409 keeps its typed edit through Cancel and a reload. */
  editConflict: { ean: '7900000000013' },
  /** A bulk phone awaiting review: the same edit 409, answered with "keep mine". */
  editKeepMine: { ean: '7900000000020' },
  /** A bulk phone awaiting review: "keep mine" saved while the page's refresh is still in flight. */
  editSlowKeepMine: { ean: '7900000000037' },
  /** A bulk phone awaiting review: the editor is cancelled after a conflict kept its text. */
  editAbandon: { ean: '7900000000051' },
  /** A bulk phone awaiting review: an edit refused by a server error leaves no draft behind. */
  editServerError: { ean: '7900000000044' },
  /** A bulk phone awaiting review: the same 409, answered with "keep mine". */
  keepMine: { ean: '7900000000143' },
  /** A bulk phone awaiting review: its edit is audited, then the restore dialog and the evidence panel are looked at. */
  surfaces: { ean: '7900000000419' },
  /** A bulk phone awaiting review that is only looked at (every route walk, axe, touch): never edited. */
  routes: { ean: '7900000000204' },
  /** Reopened, with a published version live. */
  reopened: { ean: '7900000001089' },
} as const;

/** `X-Dev-User` aliases of fixture mode: a different person per browser context. */
export const USERS = {
  reviewer: 'reviewer',
  admin: 'admin',
  requester: 'requester',
} as const;
