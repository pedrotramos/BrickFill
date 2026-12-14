/**
 * Roles and capabilities (design 4.2): the one place that says who may do what. `/api/me` sends the capabilities to
 * the client, which only decides what to show; the server enforces with `requireCapability`.
 */
export const ROLES = ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'] as const;
export type Role = (typeof ROLES)[number];

export const CAPABILITIES = [
  'catalog.read',
  'audit.read',
  'runs.read',
  'review.act',
  'review.decide',
  'review.batch',
  'enrich.request',
  'rules.edit',
  'team.manage',
  'budget.manage',
  'audit.export',
  'enrich.cancel.any',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const READ: Capability[] = ['catalog.read', 'audit.read', 'runs.read'];

const BY_ROLE: Record<Role, readonly Capability[]> = {
  REVIEWER: [...READ, 'review.act', 'review.decide'],
  REQUESTER: [...READ, 'enrich.request'],
  RULES_EDITOR: [...READ, 'rules.edit'],
  ADMIN: [...READ, ...CAPABILITIES.filter((capability) => !READ.includes(capability))],
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** The known roles of a list, without duplicates, in the canonical order. Anything else (even a lower-case role) goes. */
export function normalizeRoles(value: unknown): Role[] {
  if (!Array.isArray(value)) return [];
  return ROLES.filter((role) => value.includes(role));
}

/**
 * What a set of roles may do. `review.batch` belongs to ADMIN, and to REVIEWER only while the workspace has
 * `batch.enabled` (design 4.8); a person with several roles gets the union.
 */
export function capabilitiesFor(roles: readonly string[], options: { batchEnabled?: boolean } = {}): Capability[] {
  const held = new Set<Capability>();
  for (const role of normalizeRoles([...roles])) for (const capability of BY_ROLE[role]) held.add(capability);
  if (options.batchEnabled && roles.includes('REVIEWER')) held.add('review.batch');
  return CAPABILITIES.filter((capability) => held.has(capability));
}
