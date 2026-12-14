import { resolveEvidenceVolumePath } from '../evidence-policy';
import { sdkJobRunner, type EnrichmentRun, type JobRunner } from '../enrichment-job';
import type { ImageRoutesDeps } from '../routes/image-routes';
import { manualEvidenceStore } from '../routes/review-common';
import type { ImageFiles } from './files';

/** The most one served picture may weigh: the job writes normalized renditions of a few MB; the original is capped at 10 MB. */
const MAX_FILE_BYTES = 30 * 1024 * 1024;

// Databricks Apps rejects an env entry without a value, so the bundle passes "none" for an unset one.
const optional = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : null;
};

/** IMAGES_JOB_ID (app bundle variable images_job_id): the job that normalizes uploads; null turns uploads off. */
export function readImagesJobId(env: NodeJS.ProcessEnv = process.env): number | null {
  const id = optional(env.IMAGES_JOB_ID);
  return id && /^\d{1,19}$/.test(id) ? Number(id) : null;
}

interface FilesAccessor {
  exists(path: string): Promise<boolean>;
  download(path: string): Promise<{ contents?: ReadableStream | undefined; 'content-length'?: number }>;
}

const isAccessor = (value: unknown): value is FilesAccessor =>
  typeof value === 'object' && value !== null && 'exists' in value && 'download' in value;

/**
 * Reads the pictures through the AppKit files plugin, as the app's service principal: the evidence Volume for what the
 * job wrote (`images/...`) and the manual Volume for an original that is still where an upload put it (`manual/...`).
 * The path is always relative to the Volume root; the evidence policy admits exactly these layouts.
 */
export function volumeImageFiles(
  appkit: object,
  roots: { evidence: string | undefined; manual: string | undefined }
): ImageFiles {
  const accessor = 'files' in appkit ? appkit.files : undefined;
  return {
    async read(path) {
      const manual = path.startsWith('manual/');
      const root = manual ? roots.manual : roots.evidence;
      if (!root || typeof accessor !== 'function') return undefined;
      const handle: unknown = accessor(manual ? 'manual_evidence' : 'evidence');
      if (!isAccessor(handle)) return undefined;
      try {
        const absolute = `${root}/${path}`;
        if (!(await handle.exists(absolute))) return undefined;
        const downloaded = await handle.download(absolute);
        if (!downloaded.contents) return undefined;
        const length = downloaded['content-length'];
        if (typeof length === 'number' && length > MAX_FILE_BYTES) return undefined;
        const bytes = Buffer.from(await new Response(downloaded.contents).arrayBuffer());
        return bytes.length > MAX_FILE_BYTES ? undefined : bytes;
      } catch (error) {
        console.error('Failed to read an image file', error instanceof Error ? error.message : error);
        return undefined;
      }
    },
  };
}

/** A runner that creates the SDK client on first use, so registering the routes needs no Databricks configuration. */
function lazyRunner(): Pick<JobRunner, 'start' | 'run'> {
  let runner: JobRunner | undefined;
  const ready = () => (runner ??= sdkJobRunner());
  return {
    start: (jobId, parameters) => ready().start(jobId, parameters),
    run: (runId): Promise<EnrichmentRun> => ready().run(runId),
  };
}

let filesOverride: ImageFiles | undefined;

/** Lets the offline development start serve the pictures it seeded (server/dev); nothing else calls it. */
export function overrideImageFiles(files: ImageFiles | undefined): void {
  filesOverride = files;
}

/** What the image routes need, from the environment of the running app. */
export function imageRoutesDeps(appkit: object, manualEvidenceRoot: string | undefined): ImageRoutesDeps {
  const evidence = resolveEvidenceVolumePath(process.env.DATABRICKS_VOLUME_EVIDENCE);
  return {
    files: filesOverride ?? volumeImageFiles(appkit, { evidence, manual: manualEvidenceRoot }),
    manualEvidence: manualEvidenceStore(appkit, manualEvidenceRoot),
    job: {
      get jobId() {
        return readImagesJobId();
      },
      runner: lazyRunner(),
    },
  };
}
