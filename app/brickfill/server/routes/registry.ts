import type { Application } from 'express';
import { migrationStep } from '../db/migrate';
import { manualEvidenceStore, setupCatalogRoutes } from './catalog-routes';
import { setupConfigRoutes } from './config-routes';
import { setupCriticalityRoutes } from './criticality-routes';
import { setupLakebaseQueryRoutes } from './lakebase-query-routes';
import { setupAgentInstructionsRoutes } from './agent-instructions-routes';
import { setupAttributeRequirementRoutes } from './attribute-requirements-routes';
import { setupCategoryTemplateRoutes } from './category-templates-routes';
import { setupEnrichmentRoutes } from './enrichment-routes';
import { setupSettingsRoutes } from './settings-routes';
import { setupSecurity } from '../security';
import { setupAuditRoutes } from './audit-routes';
import { getAuthz, setupAuthz, type Authz } from '../authz';
import { setupMeRoutes } from './me-routes';
import { setupTeamRoutes } from './team-routes';
import { setupRosterRoutes } from './roster-routes';
import { setupRulesRoutes } from './rules-routes';
import { setupCatalogListRoutes } from './catalog-list-routes';
import { setupImageRoutes } from './image-routes';
import { imageRoutesDeps } from '../images/deps';
import { setupBatchRoutes } from './batch-routes';

/** What every step receives: the AppKit instance (after its plugins are ready) and the reviewers' screenshot root. */
export interface RegistryContext {
  appkit: AppKitInstance;
  manualEvidenceRoot: string | undefined;
}

type Row = Record<string, unknown>;
export interface AppKitInstance {
  lakebase: { query(text: string, params?: unknown[]): Promise<{ rows: Row[] }> };
  server: { extend(fn: (app: Application) => void): void };
  // The route setups take narrower views of the same object; this keeps one assignable shape for all of them.
  [plugin: string]: unknown;
}

export interface RegistryStep {
  name: string;
  run(context: RegistryContext): void | Promise<void>;
}

/**
 * The registry of everything the server registers at start-up, in order. Two shared registration points, each an
 * append-only block between markers: a task adds ONE line to the block it needs and edits nothing else in this file.
 *
 * - migrations: run first, in order, before any route exists (the schema runner of BE-2 goes here);
 * - routes: each `setup*Routes`, in the order the screens need (settings creates the history table the others share).
 *
 * Tests: server/routes/registry.test.ts.
 */
export const migrationSteps: RegistryStep[] = [
  // <registry:migrations:begin>
  migrationStep(),
  // <registry:migrations:end>
];

function installedAuthz(): Authz {
  const authz = getAuthz();
  if (!authz) throw new Error('The authz step must run before the routes that need roles.');
  return authz;
}

export const routeSteps: RegistryStep[] = [
  // <registry:routes:begin>
  { name: 'security', run: ({ appkit }) => setupSecurity(appkit as never) },
  {
    name: 'authz',
    run: async ({ appkit }) => {
      await setupAuthz(appkit as never);
    },
  },
  { name: 'config', run: ({ appkit }) => setupConfigRoutes(appkit as never) },
  {
    name: 'catalog',
    run: async ({ appkit, manualEvidenceRoot }) =>
      setupCatalogRoutes(appkit as never, manualEvidenceStore(appkit as never, manualEvidenceRoot)),
  },
  // settings first: it creates settings_event, the history the other editing screens share
  { name: 'settings', run: ({ appkit }) => setupSettingsRoutes(appkit as never) },
  { name: 'category-templates', run: ({ appkit }) => setupCategoryTemplateRoutes(appkit as never) },
  { name: 'attribute-requirements', run: ({ appkit }) => setupAttributeRequirementRoutes(appkit as never) },
  { name: 'agent-instructions', run: ({ appkit }) => setupAgentInstructionsRoutes(appkit as never) },
  { name: 'enrichment', run: ({ appkit }) => setupEnrichmentRoutes(appkit as never) },
  { name: 'lakebase-query', run: ({ appkit }) => setupLakebaseQueryRoutes(appkit as never) },
  { name: 'audit', run: ({ appkit }) => setupAuditRoutes(appkit as never) },
  { name: 'me', run: ({ appkit }) => setupMeRoutes(appkit as never, installedAuthz()) },
  { name: 'team', run: ({ appkit }) => setupTeamRoutes(appkit as never, installedAuthz()) },
  { name: 'roster', run: ({ appkit }) => setupRosterRoutes(appkit as never) },
  { name: 'rules', run: ({ appkit }) => setupRulesRoutes(appkit as never) },
  { name: 'criticality', run: ({ appkit }) => setupCriticalityRoutes(appkit as never) },
  { name: 'catalog-list', run: ({ appkit }) => setupCatalogListRoutes(appkit as never) },
  {
    name: 'images',
    run: ({ appkit, manualEvidenceRoot }) =>
      setupImageRoutes(appkit as never, imageRoutesDeps(appkit as never, manualEvidenceRoot)),
  },
  { name: 'batch', run: ({ appkit }) => setupBatchRoutes(appkit as never) },
  // <registry:routes:end>
];

/** Runs the migration steps, then the route steps, one at a time; the first failure stops the start-up. */
export async function runRegistry(
  context: RegistryContext,
  steps: { migrations: RegistryStep[]; routes: RegistryStep[] } = { migrations: migrationSteps, routes: routeSteps }
): Promise<void> {
  for (const step of [...steps.migrations, ...steps.routes]) await step.run(context);
}
