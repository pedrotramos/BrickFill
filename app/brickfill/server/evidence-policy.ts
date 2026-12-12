import type { FilePolicy } from '@databricks/appkit';

export function resolveEvidenceVolumePath(value: string | undefined): string | undefined {
  const root = value?.replace(/\/+$/, '');
  if (!root) return undefined;
  if (/^\/Volumes\/[^/.]+\/[^/.]+\/[^/.]+$/.test(root)) return root;
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(root)) return `/Volumes/${root.replace(/\./g, '/')}`;
  return undefined;
}

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * What the enrichment job writes under the evidence root (visual_evidence.py, evidence_recapture.py):
 * `<run>/pilot.json` and `<run>/<capture>/{source.json, coordinates.json, source.pdf, page.<img>, page-N.{png,json},
 * focus-N.{img,json}, crops/<evidence id>.png}`. Anything else is not served.
 */
const EVIDENCE_LAYOUT = new RegExp(
  `^${UUID}/(?:pilot\\.json|${UUID}/(?:source\\.json|coordinates\\.json|source\\.pdf|page\\.(?:png|jpg|webp)|page-\\d{1,4}\\.(?:png|json)|focus-\\d{1,3}\\.(?:png|jpg|webp|json)|crops/${UUID}\\.png))$`
);

/** What the server writes under the manual evidence root (manual-evidence.ts: manualScreenshotPath). */
const MANUAL_LAYOUT = /^manual\/\d{8,14}\/(?:[A-Za-z0-9_-]{1,100}|~[0-9a-f]{64})\/[0-9a-f]{64}\.(?:png|jpg|webp)$/;

/**
 * What the images job writes (`images/<gtin>/<image id>/<file>`, IMG-4). Read only by the server itself (a programmatic
 * call as the app's service principal, which the image routes make after checking the product and the role): nobody can
 * reach these files through the generic file routes, which would skip the per-product check and the role of the original.
 */
const IMAGES_LAYOUT =
  /^images\/\d{8,14}\/[0-9a-f]{32}\/(?:original\.(?:jpg|png|webp)|(?:normalized|preview|thumb)\.(?:jpg|webp))$/;

const LAYOUTS: Record<string, RegExp> = { evidence: EVIDENCE_LAYOUT, manual_evidence: MANUAL_LAYOUT };

/** Reads only: no `list` (nobody can browse the Volume) and no `preview`; every write is denied. */
const readActions = new Set(['read', 'download', 'raw', 'exists', 'metadata']);

/**
 * Who may read what from an evidence Volume: any signed-in user, one file at a time, only at an absolute, canonical
 * path under the configured root that matches the layout the job (or the upload route) writes. Relative paths, dot
 * segments, percent-encodings, NUL, backslashes, empty segments and trailing slashes all fail the layout match.
 */
export function createEvidenceReadPolicy(volumeRoot: string | undefined, volumeKey = 'evidence'): FilePolicy {
  const root = volumeRoot?.replace(/\/+$/, '');
  const layout = LAYOUTS[volumeKey] ?? EVIDENCE_LAYOUT;
  return (action, resource, user) => {
    if (!root || !/^\/Volumes\/[^/]+\/[^/]+\/[^/]+$/.test(root)) return false;
    if (resource.volume !== volumeKey || !readActions.has(action)) return false;
    const path = resource.path;
    if (typeof path !== 'string' || !path.startsWith(`${root}/`)) return false;
    const relative = path.slice(root.length + 1);
    if (volumeKey === 'evidence' && IMAGES_LAYOUT.test(relative)) return user?.isServicePrincipal === true;
    return layout.test(relative);
  };
}
