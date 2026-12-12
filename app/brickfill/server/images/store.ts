import type { ImageFacts } from '../blockers';
import type { EnrichmentRun } from '../enrichment-job';
import type { Queryable } from '../lakebase-lock';
import type { CurrentRun } from '../review-decision';
import { text } from '../settings-events';
import { imageFactsOf, type EffectiveImage, type RightsState } from './model';
import { readImageRules, type ImageRules } from './rules';

/** Reads of the image set: the rows of `enrichment.product_image` under the person's decisions (design 4.10). */

export interface Schemas {
  /** The app schema, as a quoted SQL identifier. */
  S: string;
  /** The results schema, as a quoted SQL identifier. */
  results: string;
}

type Row = Record<string, unknown>;

export interface ImageRow {
  id: string;
  origin: 'SCRAPED' | 'UPLOADED';
  status: string;
  verdict: string | null;
  verdictReasons: string[];
  autoRejectReason: string | null;
  outlierReason: string | null;
  sourceUrl: string | null;
  sourceHost: string | null;
  pageUrl: string | null;
  pageTitle: string | null;
  sourceTier: number | null;
  captureId: string | null;
  capturedAt: string | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  format: string | null;
  sha256: string | null;
  metrics: Record<string, unknown>;
  vision: Record<string, unknown>;
  treatments: string[];
  proposedSelected: boolean;
  proposedPosition: number | null;
  paths: {
    original_path: string | null;
    normalized_path: string | null;
    preview_path: string | null;
    thumb_path: string | null;
  };
  decision: null | {
    /** False for a row that only carries rights: the agent's proposal still stands for selection and rejection. */
    decided: boolean;
    selected: boolean;
    position: number | null;
    rejectReason: string | null;
    rejectNote: string | null;
    restoredReason: string | null;
    by: string;
    rights: { state: RightsState; by: string | null; at: string | null; note: string | null };
  };
  addedBy: string | null;
}

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
const obj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const instant = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null;

const hasTable = async (db: Queryable, table: string) =>
  (await db.query('SELECT to_regclass($1) IS NOT NULL AS exists', [table])).rows[0]?.exists === true;

/** The current images of a product: this run's scraped rows plus every upload, each with the person's decision, if any. */
export async function loadImageRows(db: Queryable, { S, results }: Schemas, ean: string, run: CurrentRun | undefined) {
  if (!(await hasTable(db, `${results}.product_image`))) return [];
  const found = await db.query(
    `SELECT i.image_id, i.origin, i.status, i.verdict, i.verdict_reasons, i.auto_reject_reason, i.outlier_reason,
            i.source_url, i.source_host, i.page_url, i.page_title, i.source_tier, i.capture_id, i.captured_at,
            i.width, i.height, i.bytes, i.format, i.sha256, i.metrics, i.vision, i.treatments,
            i.proposed_selected, i.proposed_position, i.original_path, i.normalized_path, i.preview_path, i.thumb_path,
            d.product_ean IS NOT NULL AS has_decision, d.decided AS d_decided, d.selected AS d_selected, d.position AS d_position,
            d.reject_reason, d.reject_note, d.restored_reason, d.updated_by AS d_by, d.rights_state, d.rights_by,
            d.rights_at, d.rights_note, u.created_by AS added_by
     FROM ${results}.product_image i
     LEFT JOIN ${S}.image_decision d ON d.product_ean = i.ean AND d.image_id = i.image_id
     LEFT JOIN ${S}.image_upload u ON u.product_ean = i.ean AND u.image_id = i.image_id
     WHERE i.ean = $1 AND (i.origin = 'UPLOADED' OR i.last_seen_run_id = $2::text)`,
    [ean, run?.runId ?? null]
  );
  return found.rows.map((row): ImageRow => {
    const rights = row.rights_state === 'CLEARED' || row.rights_state === 'FLAGGED' ? row.rights_state : 'NOT_CHECKED';
    return {
      id: String(row.image_id),
      origin: row.origin === 'UPLOADED' ? 'UPLOADED' : 'SCRAPED',
      status: String(row.status),
      verdict: text(row.verdict),
      verdictReasons: strings(row.verdict_reasons),
      autoRejectReason: text(row.auto_reject_reason),
      outlierReason: text(row.outlier_reason),
      sourceUrl: text(row.source_url),
      sourceHost: text(row.source_host),
      pageUrl: text(row.page_url),
      pageTitle: text(row.page_title),
      sourceTier: num(row.source_tier),
      captureId: text(row.capture_id),
      capturedAt: instant(row.captured_at),
      width: num(row.width),
      height: num(row.height),
      bytes: num(row.bytes),
      format: text(row.format),
      sha256: text(row.sha256),
      metrics: obj(row.metrics),
      vision: obj(row.vision),
      treatments: strings(row.treatments),
      proposedSelected: row.proposed_selected === true,
      proposedPosition: num(row.proposed_position),
      paths: {
        original_path: text(row.original_path),
        normalized_path: text(row.normalized_path),
        preview_path: text(row.preview_path),
        thumb_path: text(row.thumb_path),
      },
      decision:
        row.has_decision === true
          ? {
              decided: row.d_decided !== false,
              selected: row.d_selected === true,
              position: num(row.d_position),
              rejectReason: text(row.reject_reason),
              rejectNote: text(row.reject_note),
              restoredReason: text(row.restored_reason),
              by: String(row.d_by),
              rights: {
                state: rights,
                by: text(row.rights_by),
                at: instant(row.rights_at),
                note: text(row.rights_note),
              },
            }
          : null,
      addedBy: text(row.added_by),
    };
  });
}

const FAILED_STATUSES = new Set(['FETCH_FAILED', 'FAILED']);

/** The agent turned the image down (and nobody has decided otherwise). */
export const agentRejected = (row: ImageRow) => row.status === 'AUTO_REJECTED' || row.verdict === 'POOR';

/** What an image is in the set now: the person's decision wins; without one, the agent's proposal stands. */
export function effectiveOf(row: ImageRow): EffectiveImage & { humanRejected: boolean } {
  // a rights-only row is not a decision about the set
  const decision = row.decision?.decided ? row.decision : null;
  const humanRejected = Boolean(decision?.rejectReason);
  const rejected = humanRejected || (decision === null && agentRejected(row));
  const selected = decision ? decision.selected : row.proposedSelected && !rejected;
  return {
    id: row.id,
    selected,
    position: selected ? (decision ? decision.position : row.proposedPosition) : null,
    ready: row.paths.normalized_path !== null && !FAILED_STATUSES.has(row.status),
    rejected,
    rights: row.decision?.rights.state ?? 'NOT_CHECKED',
    humanRejected,
  };
}

/** The gallery order: the set by position, then what is left by verdict (GOOD, CHECK, POOR), then by id. */
export function galleryOrder(rows: readonly ImageRow[]): ImageRow[] {
  const rank = (verdict: string | null) => (verdict === 'GOOD' ? 0 : verdict === 'CHECK' || verdict === null ? 1 : 2);
  return rows
    .map((row) => ({ row, e: effectiveOf(row) }))
    .sort((a, b) => {
      if (a.e.selected !== b.e.selected) return a.e.selected ? -1 : 1;
      if (a.e.selected && b.e.selected)
        return (a.e.position ?? 0) - (b.e.position ?? 0) || a.row.id.localeCompare(b.row.id);
      return rank(a.row.verdict) - rank(b.row.verdict) || a.row.id.localeCompare(b.row.id);
    })
    .map(({ row }) => row);
}

export interface UploadRow {
  imageId: string;
  state: string;
  createdBy: string;
  jobRunId: number | null;
}

/** The uploads of a product that have no row from the images job yet (still being normalized, or failed). */
export async function loadOpenUploads(db: Queryable, { S, results }: Schemas, ean: string): Promise<UploadRow[]> {
  if (!(await hasTable(db, `${S}.image_upload`))) return [];
  const hasImages = await hasTable(db, `${results}.product_image`);
  const found = await db.query(
    `SELECT u.image_id, u.state, u.created_by, u.job_run_id FROM ${S}.image_upload u
     WHERE u.product_ean = $1 AND u.state <> 'DONE'
       ${hasImages ? `AND NOT EXISTS (SELECT 1 FROM ${results}.product_image i WHERE i.ean = u.product_ean AND i.image_id = u.image_id)` : ''}
     ORDER BY u.created_at, u.image_id`,
    [ean]
  );
  return found.rows.map((row) => ({
    imageId: String(row.image_id),
    state: String(row.state),
    createdBy: String(row.created_by),
    jobRunId: num(row.job_run_id),
  }));
}

/**
 * Brings the state of the open uploads up to date, as the app (the only writer of `image_upload.state`): DONE when the
 * job's row exists; FAILED when the job's run ended and left no row. A run that cannot be read changes nothing.
 */
export async function reconcileUploads(
  db: Queryable,
  schemas: Schemas,
  ean: string,
  runOf: ((runId: number) => Promise<EnrichmentRun>) | undefined
): Promise<void> {
  const { S, results } = schemas;
  if (!(await hasTable(db, `${S}.image_upload`))) return;
  if (await hasTable(db, `${results}.product_image`)) {
    await db.query(
      `UPDATE ${S}.image_upload u SET state = 'DONE'
       WHERE u.product_ean = $1 AND u.state IN ('PENDING', 'PROCESSING')
         AND EXISTS (SELECT 1 FROM ${results}.product_image i WHERE i.ean = u.product_ean AND i.image_id = u.image_id)`,
      [ean]
    );
  }
  for (const upload of await loadOpenUploads(db, schemas, ean)) {
    if (upload.state === 'FAILED' || upload.jobRunId === null || !runOf) continue;
    try {
      const run = await runOf(upload.jobRunId);
      if (run.state === 'SUCCEEDED' || run.state === 'FAILED') {
        await db.query(
          `UPDATE ${S}.image_upload SET state = 'FAILED' WHERE product_ean = $1 AND image_id = $2 AND state IN ('PENDING', 'PROCESSING')`,
          [ean, upload.imageId]
        );
      }
    } catch {
      // the Jobs API is unreachable: leave the upload as it is, the next read tries again
    }
  }
}

export interface SetState {
  images: ImageRow[];
  uploads: UploadRow[];
  rules: ImageRules;
  consistencyScore: number | null;
  confirmed: boolean;
  processing: boolean;
}

/** Everything the gallery and the blockers need about one product's images, read through `db` (a transaction or the pool). */
export async function loadSetState(
  db: Queryable,
  schemas: Schemas,
  ean: string,
  run: CurrentRun | undefined
): Promise<SetState> {
  const { S, results } = schemas;
  // one query at a time: `db` may be a single transaction client, which cannot run two statements at once
  const images = await loadImageRows(db, schemas, ean, run);
  const uploads = await loadOpenUploads(db, schemas, ean);
  const rules = await readImageRules(db, schemas, ean);
  const confirmation = await db.query(`SELECT run_id FROM ${S}.image_set_confirmation WHERE product_ean = $1`, [ean]);
  const set = (await hasTable(db, `${results}.product_image_set`))
    ? await db.query(`SELECT consistency_score FROM ${results}.product_image_set WHERE ean = $1`, [ean])
    : { rows: [] as Row[] };
  return {
    images,
    uploads,
    rules,
    consistencyScore: num(set.rows[0]?.consistency_score),
    confirmed: run !== undefined && confirmation.rows[0]?.run_id === run.runId,
    processing: uploads.some((upload) => upload.state === 'PENDING' || upload.state === 'PROCESSING'),
  };
}

/**
 * The facts of the blockers for one product, or undefined when images were never processed for it (no rows, no set, no
 * upload): such a product has no image gate, so products enriched before the images feature stay approvable.
 */
export async function readImageFacts(
  db: Queryable,
  schemas: Schemas,
  ean: string,
  run: CurrentRun | undefined
): Promise<ImageFacts | undefined> {
  const state = await loadSetState(db, schemas, ean, run);
  const hasSet = (await hasTable(db, `${schemas.results}.product_image_set`))
    ? (await db.query(`SELECT 1 FROM ${schemas.results}.product_image_set WHERE ean = $1`, [ean])).rows.length > 0
    : false;
  const minimum = state.rules.required ? state.rules.minImages : 0;
  if (state.images.length === 0 && state.uploads.length === 0 && !hasSet) {
    // never processed: with no minimum there is no gate (products enriched before the images feature stay approvable); with
    // one, the rule wins and the only fact is that nothing is selected (there is no set to confirm and no rights to clear)
    if (minimum === 0) return undefined;
    return {
      confirmed: true,
      processing: false,
      selected: 0,
      minimum,
      rightsCleared: true,
      requireRightsCleared: false,
    };
  }
  return imageFactsOf({
    images: state.images.map(effectiveOf),
    confirmed: state.confirmed,
    processing: state.processing,
    minimum,
    requireRightsCleared: state.rules.requireRightsCleared,
  });
}
