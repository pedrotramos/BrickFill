import type { Application } from 'express';
import { readAppSchema } from '../app-config';
import { createBatchFlag } from '../batch/enabled';
import { shouldRunMigrations } from '../db/migrate';
import type { Queryable } from '../lakebase-lock';
import { createAuthz, type Authz } from './service';
import { installAuthz } from './require-capability';

export { CAPABILITIES, ROLES, capabilitiesFor, isRole, normalizeRoles } from './capabilities';
export type { Capability, Role } from './capabilities';
export { can, getAuthz, installAuthz, requireCapability } from './require-capability';
export type { CapabilityGuard, GuardOptions } from './require-capability';
export { createAuthz } from './service';
export type { Access, Authz, Limits } from './service';

interface AppKitWithLakebase {
  lakebase: Queryable;
  server: { extend(fn: (app: Application) => void): void };
}

/**
 * The `authz` registry step: builds the role service on the app's Lakebase, installs it for the guards and seeds the
 * team from the deployment variables (SETTINGS_EDITORS, AGENT_INSTRUCTIONS_EDITORS, APP_ADMINS). Without a database
 * (plain `npm run dev`) there is nothing to seed.
 */
export async function setupAuthz(appkit: AppKitWithLakebase, env: NodeJS.ProcessEnv = process.env): Promise<Authz> {
  const schema = readAppSchema(env).sql;
  // `batch.enabled` (BE-11) gives reviewers the review.batch capability; read from the workspace settings
  const batch = createBatchFlag(appkit.lakebase, schema);
  const authz = createAuthz({
    db: appkit.lakebase,
    schema,
    env,
    batchEnabled: batch.enabled,
    batchEnabledNow: batch.refresh,
  });
  installAuthz(authz);
  if (shouldRunMigrations(env)) await authz.bootstrap();
  await batch.refresh();
  return authz;
}
