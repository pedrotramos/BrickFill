import { z } from 'zod';
import { ApiError, ensureOk, errorText } from './api-errors';
import { api, ConflictError, type ConflictInfo } from './api/client';
import { toSetItems, type SetItem } from './image-order';
import { ACCEPTED_IMAGE_TYPES, MAX_SCREENSHOT_BYTES } from './manual-evidence';
import { parseCatalogPage } from './catalog-query';

/*
 * The images of a product as the screens use them (ui-spec §4.6, design 4.10): the gallery the server answers with,
 * tolerantly parsed; which shelf an image belongs to; the one composite verdict of a tile; the rows of the quality
 * checks; the reasons to reject; and the calls that change the set. No storage path ever reaches the client: image bytes
 * come from the app's own file route, by product and image id.
 */

export const REJECT_REASONS = [
  'WATERMARK',
  'LOW_RESOLUTION',
  'WRONG_PRODUCT',
  'POOR_BACKGROUND_OR_CROP',
  'DUPLICATE',
  'OTHER',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const RIGHTS_STATES = ['NOT_CHECKED', 'CLEARED', 'FLAGGED'] as const;
export type RightsState = (typeof RIGHTS_STATES)[number];

export const VARIANTS = ['thumb', 'preview', 'normalized', 'original'] as const;
export type Variant = (typeof VARIANTS)[number];

export const NOTE_MAX_LENGTH = 500;
export const CHECK_KEYS = ['resolution', 'background', 'watermark', 'framing', 'angle', 'sharpness'] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];
export type Level = 'pass' | 'warn' | 'fail';
export type Verdict = 'good' | 'check' | 'poor';
export type OutlierReason = 'BACKGROUND' | 'FRAMING' | 'LIGHTING' | 'STYLE';

export interface ImageCheck {
  value: string | number | null;
  level: Level;
}

export interface GalleryImage {
  id: string;
  position: number | null;
  selected: boolean;
  rejected: boolean;
  rejectedByAgent: boolean;
  rejectedBy: string | null;
  rejectReason: string | null;
  origin: 'SCRAPED' | 'UPLOADED';
  source: {
    url: string | null;
    host: string | null;
    pageUrl: string | null;
    tier: number | null;
    title: string | null;
    capturedAt: string | null;
    captureRef: string | null;
  };
  original: { width: number | null; height: number | null; bytes: number | null; format: string | null };
  /** The deterministic treatments applied to make the normalized picture; null while it has none (cannot be selected). */
  normalized: { width: number; height: number; treatments: string[] } | null;
  status: 'READY' | 'PROCESSING' | 'FAILED';
  /** Has a normalized picture and is not failed: the only kind of image that can be in the published set. */
  ready: boolean;
  verdict: Verdict;
  reasons: string[];
  checks: Record<CheckKey, ImageCheck>;
  outlier: OutlierReason | null;
  rights: { state: RightsState; by: string | null; at: string | null; note: string | null };
  addedBy: string | null;
}

export interface GallerySet {
  consistencyScore: number | null;
  selectedCount: number;
  recommendedMin: number;
  recommendedMax: number;
  required: boolean;
  confirmed: boolean;
  processing: boolean;
  lastEventId: string | null;
}

export interface Gallery {
  set: GallerySet;
  images: GalleryImage[];
}

/* ---- reading ---- */

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const count = (value: unknown, fallback: number): number => {
  const n = num(value);
  return n !== null && n >= 0 ? Math.floor(n) : fallback;
};
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const OUTLIERS: readonly string[] = ['BACKGROUND', 'FRAMING', 'LIGHTING', 'STYLE'];

function parseCheck(raw: unknown): ImageCheck {
  const body = record(raw);
  const level = body?.level === 'pass' || body?.level === 'fail' ? body.level : 'warn';
  const value = body?.value;
  return { value: typeof value === 'string' || typeof value === 'number' ? value : null, level };
}

function parseImage(raw: unknown): GalleryImage | null {
  const body = record(raw);
  const id = text(body?.id);
  if (!body || !id || !ID.test(id)) return null;
  const source = record(body.source) ?? {};
  const original = record(body.original) ?? {};
  const normalized = record(body.normalized);
  const quality = record(body.quality) ?? {};
  const checks = record(quality.checks) ?? {};
  const consistency = record(body.consistency) ?? {};
  const rights = record(body.rights) ?? {};
  const status = body.status === 'PROCESSING' || body.status === 'FAILED' ? body.status : 'READY';
  const rejected = body.decision === 'REJECTED';
  const by = text(body.rejectedBy);
  const verdict = quality.verdict === 'GOOD' ? 'good' : quality.verdict === 'POOR' ? 'poor' : 'check';
  const norm =
    normalized && num(normalized.width) !== null && num(normalized.height) !== null
      ? {
          width: normalized.width as number,
          height: normalized.height as number,
          treatments: Array.isArray(normalized.treatments)
            ? normalized.treatments.filter((item): item is string => typeof item === 'string')
            : [],
        }
      : null;
  const outlier = typeof consistency.reason === 'string' && OUTLIERS.includes(consistency.reason);
  return {
    id,
    position: num(body.position),
    selected: body.selected === true,
    rejected,
    rejectedByAgent: rejected && by === 'AGENT',
    rejectedBy: rejected ? by : null,
    rejectReason: rejected ? text(body.rejectReason) : null,
    origin: body.origin === 'UPLOADED' ? 'UPLOADED' : 'SCRAPED',
    source: {
      url: text(source.url),
      host: text(source.host),
      pageUrl: text(source.pageUrl),
      tier: num(source.tier),
      title: text(source.title),
      capturedAt: text(source.capturedAt),
      captureRef: text(source.captureRef),
    },
    original: {
      width: num(original.width),
      height: num(original.height),
      bytes: num(original.bytes),
      format: text(original.format),
    },
    normalized: norm,
    status,
    ready: norm !== null && status === 'READY',
    verdict,
    reasons: Array.isArray(quality.reasons)
      ? quality.reasons.filter((item): item is string => typeof item === 'string')
      : [],
    checks: Object.fromEntries(CHECK_KEYS.map((key) => [key, parseCheck(checks[key])])) as Record<CheckKey, ImageCheck>,
    outlier: outlier ? (consistency.reason as OutlierReason) : consistency.outlier === true ? 'STYLE' : null,
    rights: {
      state: (RIGHTS_STATES as readonly unknown[]).includes(rights.state)
        ? (rights.state as RightsState)
        : 'NOT_CHECKED',
      by: text(rights.by),
      at: text(rights.at),
      note: text(rights.note),
    },
    addedBy: text(body.addedBy),
  };
}

export function parseGallery(raw: unknown): Gallery {
  const body = record(raw);
  const set = record(body?.set) ?? {};
  const images = Array.isArray(body?.images)
    ? body.images.map(parseImage).filter((i): i is GalleryImage => i !== null)
    : [];
  const event = set.lastEventId;
  return {
    set: {
      consistencyScore: num(set.consistencyScore),
      selectedCount: count(set.selectedCount, 0),
      recommendedMin: count(set.recommendedMin, 1),
      recommendedMax: Math.max(1, count(set.recommendedMax, 5)),
      required: set.required === true,
      confirmed: set.confirmed === true,
      processing: set.processing === true,
      lastEventId: typeof event === 'string' || typeof event === 'number' ? String(event) : null,
    },
    images,
  };
}

/** The app's own route for one picture of one image (thumb, preview, normalized, original); no storage path. */
export const variantUrl = (ean: string, id: string, variant: Variant): string =>
  `/api/products/${encodeURIComponent(ean)}/images/${encodeURIComponent(id)}/file/${variant}`;

/* ---- shelves and states ---- */

export interface Shelves {
  /** The publishing order: selected images by position (the first is the cover). */
  selected: GalleryImage[];
  candidates: GalleryImage[];
  rejected: GalleryImage[];
}

export function shelves(images: readonly GalleryImage[]): Shelves {
  const selected = images
    .filter((image) => image.selected && !image.rejected)
    .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
  return {
    selected,
    candidates: images.filter((image) => !image.selected && !image.rejected),
    rejected: images.filter((image) => image.rejected),
  };
}

export type GalleryStatus = 'empty' | 'processing' | 'allRejected' | 'ready';

export function galleryStatus(gallery: Gallery): GalleryStatus {
  if (gallery.set.processing || gallery.images.some((image) => image.status === 'PROCESSING')) return 'processing';
  if (gallery.images.length === 0) return 'empty';
  if (gallery.images.every((image) => image.rejected)) return 'allRejected';
  return 'ready';
}

/* ---- consistency and the one verdict of a tile ---- */

export function consistencyLevel(score: number | null): Verdict | null {
  if (score === null) return null;
  return score >= 80 ? 'good' : score >= 60 ? 'check' : 'poor';
}

export function outlierSummary(selected: readonly GalleryImage[]) {
  return selected.flatMap((image, index) =>
    image.outlier ? [{ id: image.id, position: index + 1, reason: image.outlier }] : []
  );
}

/** One badge per tile (Miller): the worst of the quality verdict and the consistency, with the reason that explains it. */
export function tileVerdict(image: GalleryImage): { tone: Verdict; reason: string | null } {
  if (image.verdict === 'good' && image.outlier) return { tone: 'check', reason: `outlier.${image.outlier}` };
  return { tone: image.verdict, reason: image.reasons[0] ?? (image.outlier ? `outlier.${image.outlier}` : null) };
}

/* ---- the quality checks ---- */

export interface CheckRow {
  key: CheckKey;
  level: Level;
  /** A ready-to-show measurement ("1600 px", "78%"), or null when it was not measured. */
  value: string | null;
  /** A word to translate (`images:checkValue.<key>.<valueKey>`), for background and angle. */
  valueKey: string | null;
}

export function checkDisplay(image: GalleryImage): CheckRow[] {
  return CHECK_KEYS.map((key) => {
    const { value, level } = image.checks[key];
    let shown: string | null = null;
    let valueKey: string | null = null;
    if (value !== null) {
      if (key === 'resolution' && typeof value === 'number') shown = `${Math.round(value)} px`;
      else if ((key === 'framing' || key === 'watermark') && typeof value === 'number')
        shown = `${Math.round(value * 100)}%`;
      else if (key === 'sharpness' && typeof value === 'number') shown = value.toFixed(2);
      else if (typeof value === 'string') valueKey = value;
    }
    return { key, level, value: shown, valueKey };
  });
}

const TREATMENTS: Record<string, string> = {
  crop: 'crop',
  square: 'square',
  background_white: 'background',
  bg_normalize: 'background',
  bg_skipped: 'backgroundKept',
  exif_transpose: 'rotate',
  alpha_flatten: 'flatten',
  icc_to_srgb: 'color',
};

/** The treatments the reviewer reads, as keys of `images:treatment.*`; unknown ones stay out of the sentence. */
export function treatmentKeys(treatments: readonly string[]): string[] {
  const keys = treatments.map((item) => TREATMENTS[item.toLowerCase()]).filter((key): key is string => Boolean(key));
  return [...new Set(keys)];
}

/* ---- reject and restore ---- */

export interface RejectDraft {
  reasonCode: RejectReason | null;
  note: string;
}

export function rejectProblem(draft: RejectDraft): 'REASON' | 'NOTE' | null {
  if (!draft.reasonCode || !REJECT_REASONS.includes(draft.reasonCode)) return 'REASON';
  if (draft.reasonCode === 'OTHER' && !draft.note.trim()) return 'NOTE';
  return null;
}

export const restoreProblem = (reason: string): 'REASON' | null => (reason.trim() ? null : 'REASON');

/* ---- saving the set ---- */

export interface SetRequest {
  items: SetItem[];
  confirm: boolean;
  expectedEventId: string | null;
}

export function setRequestBody(
  order: readonly string[],
  previouslySelected: readonly string[],
  options: { confirm: boolean; expectedEventId: string | null }
): SetRequest {
  return { items: toSetItems(order, previouslySelected), ...options };
}

export type SaveFailure =
  | { kind: 'conflict'; conflict: ConflictInfo }
  | { kind: 'error'; message: string; code: string | null };

/** A 409 keeps the person's order as a draft and asks; anything else is an error to show with a retry. */
export function classifySaveFailure(error: unknown): SaveFailure {
  if (error instanceof ConflictError) return { kind: 'conflict', conflict: error.conflict };
  if (error instanceof ApiError) return { kind: 'error', message: error.message, code: error.code };
  return { kind: 'error', message: errorText(error, 'images:error.save'), code: null };
}

/**
 * The change the server reports for a set save lists two comma-separated runs of 32-character ids: unreadable in a
 * dialog. Each id becomes its first four characters (the same short name a candidate carries), and the field gets a
 * name a person understands. Other changes pass through.
 */
export function readableConflict(conflict: ConflictInfo, fieldLabel: string, empty: string): ConflictInfo {
  const short = (value: string | null) =>
    value === null
      ? null
      : value
          .split(',')
          .filter(Boolean)
          .map((id) => id.trim().slice(0, 4))
          .join(' › ') || empty;
  return {
    ...conflict,
    changes: conflict.changes.map((change) =>
      change.field === 'images.set'
        ? { ...change, label: fieldLabel, before: short(change.before), after: short(change.after) }
        : change
    ),
  };
}

/* ---- calls ---- */

const GalleryResponse = z.unknown().transform(parseGallery);
const base = (ean: string) => `/api/products/${encodeURIComponent(ean)}/images`;

export const loadGallery = (ean: string, signal?: AbortSignal) =>
  api.request(base(ean), GalleryResponse, { signal, fallbackKey: 'images:error.load' });

export const saveSet = (ean: string, body: SetRequest) =>
  api.request(`${base(ean)}/set`, GalleryResponse, { method: 'PUT', body, fallbackKey: 'images:error.save' });

export const rejectImage = (ean: string, id: string, draft: RejectDraft) =>
  api.request(`${base(ean)}/${encodeURIComponent(id)}/reject`, GalleryResponse, {
    method: 'POST',
    body: { reasonCode: draft.reasonCode, note: draft.note.trim() || undefined },
    fallbackKey: 'images:error.save',
  });

export const restoreImage = (ean: string, id: string, reason: string) =>
  api.request(`${base(ean)}/${encodeURIComponent(id)}/restore`, GalleryResponse, {
    method: 'POST',
    body: { reason: reason.trim() },
    fallbackKey: 'images:error.save',
  });

export const setRights = (ean: string, id: string, state: RightsState) =>
  api.request(`${base(ean)}/${encodeURIComponent(id)}/rights`, GalleryResponse, {
    method: 'PUT',
    body: { state },
    fallbackKey: 'images:error.save',
  });

export function uploadProblem(file: Pick<File, 'type' | 'size'>): 'TYPE' | 'SIZE' | null {
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) return 'TYPE';
  if (file.size > MAX_SCREENSHOT_BYTES) return 'SIZE';
  return null;
}

/** Sends one picture; the server stores it, and the images job normalizes it (it shows up processing, then ready). */
export async function uploadImage(ean: string, file: File): Promise<void> {
  const response = await fetch(`${base(ean)}/uploads`, {
    method: 'POST',
    // X-BrickFill-Upload: required by the server's CSRF check
    headers: { 'Content-Type': file.type, 'X-BrickFill-Upload': '1' },
    body: file,
    credentials: 'same-origin',
  });
  await ensureOk(response, 'images:error.upload');
}

/** Pictures of products already published in a category, to judge the set against the catalog's look. */
export async function loadCategorySamples(category: string, exceptEan: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ tab: 'published', category, limit: '6' });
  const page = await api.request(`/api/catalog/products?${query.toString()}`, z.unknown().transform(parseCatalogPage), {
    signal,
    fallbackKey: 'errors:CATALOG_LOAD_FAILED',
  });
  return page.rows
    .filter((row) => row.ean !== exceptEan && row.images.primaryThumbUrl)
    .slice(0, 5)
    .map((row) => ({ ean: row.ean, title: row.title, thumbUrl: row.images.primaryThumbUrl as string }));
}
