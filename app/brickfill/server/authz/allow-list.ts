/**
 * Non-GET routes that are not behind `requireCapability`, each with the reason. The route-table test fails for a
 * registered write that is neither guarded nor listed here, and for an entry that no longer exists.
 */
export interface PublicRoute {
  /** `METHOD /path`, as registered. */
  route: string;
  reason: string;
  /** Registered by something other than our route files (AppKit), so the test cannot see it. */
  external?: boolean;
}

export const PUBLIC_ROUTES: readonly PublicRoute[] = [
  {
    route: 'ANY /api/files/*',
    external: true,
    reason:
      'Mounted by the AppKit files plugin, not by us: each volume has its own policy (evidence is read-only, the ' +
      'reviewers screenshot volume is written only through the catalog routes, the generic volume is deny-all).',
  },
];
