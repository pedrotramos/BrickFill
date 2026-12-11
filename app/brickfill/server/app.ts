import { createApp, files, lakebase, server } from '@databricks/appkit';
import { createEvidenceReadPolicy, resolveEvidenceVolumePath } from './evidence-policy';
import { MAX_SCREENSHOT_BYTES, createManualEvidencePolicy } from './manual-evidence';
import { runRegistry, type RegistryContext } from './routes/registry';
import { setupStaticAssets } from './static-assets';

type LakebaseConfig = NonNullable<Parameters<typeof lakebase>[0]>;

/**
 * What a caller other than the production entry may change. The production entry (server.ts) passes nothing; the
 * local-development entry passes a host to bind, a Postgres pool and a hook to run before the routes exist.
 */
export interface StartOptions {
  /** AppKit's workspace client, when the caller supplies one instead of letting AppKit authenticate. */
  client?: unknown;
  /** Interface the HTTP server binds to (AppKit's default when absent). */
  host?: string;
  /** Lakebase plugin configuration (the platform's OAuth pool when absent). */
  lakebase?: LakebaseConfig;
  /** Runs once the plugins are ready and before any route is registered. */
  beforeRoutes?: (appkit: unknown) => void | Promise<void>;
}

export interface PluginOptions extends Pick<StartOptions, 'host' | 'lakebase'> {
  evidenceRoot: string | undefined;
  manualEvidenceRoot: string | undefined;
}

/** The AppKit plugins of the app: files (evidence and reviewers' screenshots), Lakebase and the HTTP server. */
export function createPlugins({ evidenceRoot, manualEvidenceRoot, host, lakebase: lakebaseConfig }: PluginOptions) {
  return [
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
    lakebase(lakebaseConfig),
    server(host ? { host } : undefined),
  ];
}

export function startServer(options: StartOptions = {}) {
  const evidenceRoot = resolveEvidenceVolumePath(process.env.DATABRICKS_VOLUME_EVIDENCE);
  if (evidenceRoot) {
    process.env.DATABRICKS_VOLUME_EVIDENCE = evidenceRoot;
    // AppKit 0.38.1 also validates the static default resource even for named volumes.
    process.env.DATABRICKS_VOLUME_FILES = evidenceRoot;
  }
  // Reviewers' screenshots: the only Volume the app writes (WRITE_VOLUME), always through the catalog routes.
  const manualEvidenceRoot = resolveEvidenceVolumePath(process.env.DATABRICKS_VOLUME_MANUAL_EVIDENCE);
  if (manualEvidenceRoot) process.env.DATABRICKS_VOLUME_MANUAL_EVIDENCE = manualEvidenceRoot;
  return createApp({
    client: options.client as never,
    plugins: createPlugins({
      evidenceRoot,
      manualEvidenceRoot,
      host: options.host,
      lakebase: options.lakebase,
    }),
    async onPluginsReady(appkit) {
      await options.beforeRoutes?.(appkit);
      appkit.server.extend((app) => setupStaticAssets(app));
      await runRegistry({ appkit, manualEvidenceRoot } as unknown as RegistryContext);
    },
  }).catch(console.error);
}
