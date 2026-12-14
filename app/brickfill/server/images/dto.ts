import type { ImageRules } from './rules';
import { effectiveOf, galleryOrder, type ImageRow, type SetState, type UploadRow } from './store';

/** The gallery as the screens read it (design 4.10, `ImageDto`): no storage path ever leaves the server. */

type Level = 'pass' | 'warn' | 'fail';
interface Check {
  value: string | number | null;
  level: Level;
}

export interface ImageDto {
  id: string;
  position: number | null;
  selected: boolean;
  decision: 'AUTO' | 'PICKED' | 'REJECTED';
  rejectReason?: string;
  rejectedBy: string | null;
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
  normalized: { width: number; height: number; treatments: string[] } | null;
  status: 'READY' | 'PROCESSING' | 'FAILED';
  quality: {
    verdict: 'GOOD' | 'CHECK' | 'POOR';
    reasons: string[];
    checks: Record<'resolution' | 'background' | 'watermark' | 'framing' | 'angle' | 'sharpness', Check>;
  };
  consistency: { outlier: boolean; reason?: 'BACKGROUND' | 'FRAMING' | 'LIGHTING' | 'STYLE' };
  rights: { state: string; by?: string; at?: string; note?: string };
  addedBy: string | null;
}

const OUTLIERS = ['BACKGROUND', 'FRAMING', 'LIGHTING', 'STYLE'] as const;
const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function checksOf(row: ImageRow, rules: ImageRules): ImageDto['quality']['checks'] {
  const reasons = new Set(row.verdictReasons);
  if (row.autoRejectReason) reasons.add(row.autoRejectReason);
  const side = row.width !== null && row.height !== null ? Math.min(row.width, row.height) : null;
  const sharpness = number(row.metrics.sharpness);
  const fill = number(row.metrics.fill_ratio);
  const watermark = number(obj(row.vision.watermark).confidence);
  const role = typeof row.vision.role === 'string' ? row.vision.role : null;
  const uniform = row.metrics.border_uniform;
  return {
    resolution: {
      value: side,
      level: side === null ? 'warn' : side >= rules.minSide ? 'pass' : side >= rules.rejectBelow ? 'warn' : 'fail',
    },
    background: {
      value: uniform === true ? 'UNIFORM' : uniform === false ? 'BUSY' : null,
      level: reasons.has('IMG_BG_NOT_NORMALIZABLE')
        ? 'fail'
        : uniform === false
          ? 'warn'
          : uniform === true
            ? 'pass'
            : 'warn',
    },
    watermark: {
      value: watermark,
      level: reasons.has('IMG_WATERMARK') ? 'fail' : reasons.has('IMG_WATERMARK_SUSPECTED') ? 'warn' : 'pass',
    },
    framing: { value: fill, level: reasons.has('IMG_FRAMING') ? 'warn' : 'pass' },
    angle: {
      value: role,
      level: reasons.has('IMG_ROLE_EXCLUDED')
        ? 'fail'
        : role === null
          ? 'warn'
          : rules.allowedRoles.includes(role)
            ? 'pass'
            : 'warn',
    },
    sharpness: {
      value: sharpness,
      level: sharpness === null ? 'warn' : sharpness >= rules.minSharpness ? 'pass' : 'warn',
    },
  };
}

const obj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function imageDto(row: ImageRow, rules: ImageRules): ImageDto {
  const e = effectiveOf(row);
  const decision = row.decision?.decided ? row.decision : null;
  const agent = !decision && e.rejected;
  const reasons = [
    ...row.verdictReasons,
    ...(row.autoRejectReason && !row.verdictReasons.includes(row.autoRejectReason) ? [row.autoRejectReason] : []),
  ];
  const outlier = OUTLIERS.find((reason) => reason === row.outlierReason);
  const rights = row.decision?.rights;
  return {
    id: row.id,
    position: e.position,
    selected: e.selected,
    decision: e.rejected ? 'REJECTED' : decision ? 'PICKED' : 'AUTO',
    ...(e.rejected
      ? { rejectReason: agent ? (row.autoRejectReason ?? 'AGENT_REJECTED') : (decision?.rejectReason ?? undefined) }
      : {}),
    rejectedBy: e.rejected ? (agent ? 'AGENT' : (decision?.by ?? null)) : null,
    origin: row.origin,
    source: {
      url: row.sourceUrl,
      host: row.sourceHost,
      pageUrl: row.pageUrl,
      tier: row.sourceTier,
      title: row.pageTitle,
      capturedAt: row.capturedAt,
      captureRef: row.captureId,
    },
    original: { width: row.width, height: row.height, bytes: row.bytes, format: row.format },
    normalized: e.ready ? { width: rules.canvas, height: rules.canvas, treatments: row.treatments } : null,
    status: row.status === 'FETCH_FAILED' || row.status === 'FAILED' ? 'FAILED' : 'READY',
    quality: {
      verdict: row.verdict === 'GOOD' || row.verdict === 'POOR' ? row.verdict : 'CHECK',
      reasons,
      checks: checksOf(row, rules),
    },
    consistency: { outlier: outlier !== undefined, ...(outlier ? { reason: outlier } : {}) },
    rights: {
      state: rights?.state ?? 'NOT_CHECKED',
      ...(rights?.by ? { by: rights.by } : {}),
      ...(rights?.at ? { at: rights.at } : {}),
      ...(rights?.note ? { note: rights.note } : {}),
    },
    addedBy: row.addedBy,
  };
}

/** An upload the job has not answered for yet: all the page can say is that it is being normalized (or that it failed). */
export function uploadDto(upload: UploadRow): ImageDto {
  return {
    id: upload.imageId,
    position: null,
    selected: false,
    decision: 'AUTO',
    rejectedBy: null,
    origin: 'UPLOADED',
    source: { url: null, host: null, pageUrl: null, tier: null, title: null, capturedAt: null, captureRef: null },
    original: { width: null, height: null, bytes: null, format: null },
    normalized: null,
    status: upload.state === 'FAILED' ? 'FAILED' : 'PROCESSING',
    quality: {
      verdict: 'CHECK',
      reasons: [],
      checks: {
        resolution: { value: null, level: 'warn' },
        background: { value: null, level: 'warn' },
        watermark: { value: null, level: 'warn' },
        framing: { value: null, level: 'warn' },
        angle: { value: null, level: 'warn' },
        sharpness: { value: null, level: 'warn' },
      },
    },
    consistency: { outlier: false },
    rights: { state: 'NOT_CHECKED' },
    addedBy: upload.createdBy,
  };
}

export interface GalleryDto {
  set: {
    consistencyScore: number | null;
    selectedCount: number;
    recommendedMin: number;
    recommendedMax: number;
    required: boolean;
    confirmed: boolean;
    processing: boolean;
    lastEventId: string | null;
  };
  images: ImageDto[];
}

export function galleryDto(state: SetState, lastEventId: string | null): GalleryDto {
  const images = galleryOrder(state.images).map((row) => imageDto(row, state.rules));
  return {
    set: {
      consistencyScore: state.consistencyScore,
      selectedCount: images.filter((image) => image.selected).length,
      recommendedMin: state.rules.recommendedMin,
      recommendedMax: state.rules.maxImages,
      required: state.rules.required,
      confirmed: state.confirmed,
      processing: state.processing,
      lastEventId,
    },
    images: [...images, ...state.uploads.map(uploadDto)],
  };
}
