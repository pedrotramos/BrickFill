import { createApp, files, lakebase, server } from '@databricks/appkit';
import { createEvidenceReadPolicy, resolveEvidenceVolumePath } from './evidence-policy';
import { MAX_SCREENSHOT_BYTES, createManualEvidencePolicy } from './manual-evidence';
import { setupStaticAssets } from './static-assets';
import { applyFixtureEnv, fixtureConfig, fixtureWorkspaceClient } from './dev/fixture-mode';
import { runRegistry, type RegistryContext } from './routes/registry';

// Offline fixture mode (BRICKFILL_FIXTURE=1, development only): a local Postgres with a password pool, no Databricks.
const fixture = fixtureConfig();
if (fixture) applyFixtureEnv();

const evidenceRoot = resolveEvidenceVolumePath(process.env.DATABRICKS_VOLUME_EVIDENCE);
if (evidenceRoot) {
  process.env.DATABRICKS_VOLUME_EVIDENCE = evidenceRoot;
  // AppKit 0.38.1 also validates the static default resource even for named volumes.
  process.env.DATABRICKS_VOLUME_FILES = evidenceRoot;
}
// Reviewers' screenshots: the only Volume the app writes (WRITE_VOLUME), always through the catalog routes.
const manualEvidenceRoot = resolveEvidenceVolumePath(process.env.DATABRICKS_VOLUME_MANUAL_EVIDENCE);
if (manualEvidenceRoot) process.env.DATABRICKS_VOLUME_MANUAL_EVIDENCE = manualEvidenceRoot;
createApp({
  client: fixture ? (fixtureWorkspaceClient() as never) : undefined,
  plugins: [
    files({
      volumes: {
        evidence: { policy: createEvidenceReadPolicy(evidenceRoot) },
        manual_evidence: {
          policy: createManualEvidencePolicy(manualEvidenceRoot),
          maxUploadSize: MAX_SCREENSHOT_BYTES,
        },
        files: { policy: files.policy.denyAll() },
      },
    }),
    lakebase(fixture ? { pool: fixture.pool } : undefined),
    server(),
  ],
  async onPluginsReady(appkit) {
    if (fixture) {
      // dynamic: the dev code (and its pg client) is never loaded by a production start
      const { setupFixtureMode } = await import('./dev/setup');
      await setupFixtureMode(appkit as never, fixture);
    }
    appkit.server.extend((app) => setupStaticAssets(app));
    await runRegistry({ appkit, manualEvidenceRoot } as unknown as RegistryContext);
  },
}).catch(console.error);
