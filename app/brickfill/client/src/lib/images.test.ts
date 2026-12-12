import { describe, expect, it } from 'vitest';
import { ApiError } from './api-errors';
import { ConflictError } from './api/client';
import {
  REJECT_REASONS,
  checkDisplay,
  classifySaveFailure,
  consistencyLevel,
  galleryStatus,
  outlierSummary,
  parseGallery,
  readableConflict,
  rejectProblem,
  restoreProblem,
  setRequestBody,
  shelves,
  tileVerdict,
  treatmentKeys,
  variantUrl,
  type GalleryImage,
} from './images';

const dto = (over: Record<string, unknown> = {}) => ({
  id: 'a'.repeat(32),
  position: 1,
  selected: true,
  decision: 'AUTO',
  rejectedBy: null,
  origin: 'SCRAPED',
  source: {
    url: 'https://cdn.example.com/a.jpg',
    host: 'cdn.example.com',
    pageUrl: 'https://shop.example.com/p/1',
    tier: 1,
    title: 'Page',
    capturedAt: '2026-12-01T09:00:00Z',
    captureRef: null,
  },
  original: { width: 1600, height: 1600, bytes: 1000, format: 'JPEG' },
  normalized: { width: 2000, height: 2000, treatments: ['CROP', 'bg_normalize'] },
  status: 'READY',
  quality: {
    verdict: 'GOOD',
    reasons: [],
    checks: {
      resolution: { value: 1600, level: 'pass' },
      background: { value: 'UNIFORM', level: 'pass' },
      watermark: { value: 0.01, level: 'pass' },
      framing: { value: 0.78, level: 'pass' },
      angle: { value: 'front', level: 'pass' },
      sharpness: { value: 0.9, level: 'pass' },
    },
  },
  consistency: { outlier: false },
  rights: { state: 'NOT_CHECKED' },
  addedBy: null,
  ...over,
});

const gallery = (images: unknown[], set: Record<string, unknown> = {}) =>
  parseGallery({
    set: {
      consistencyScore: 86,
      selectedCount: 1,
      recommendedMin: 3,
      recommendedMax: 5,
      required: false,
      confirmed: false,
      processing: false,
      lastEventId: '41',
      ...set,
    },
    images,
  });

const id = (letter: string) => letter.repeat(32);

describe('reading the gallery', () => {
  it('reads the set and the images the server sent', () => {
    const g = gallery([dto()]);
    expect(g.set).toMatchObject({
      consistencyScore: 86,
      recommendedMin: 3,
      recommendedMax: 5,
      required: false,
      confirmed: false,
      processing: false,
      lastEventId: '41',
    });
    expect(g.images).toHaveLength(1);
    expect(g.images[0]).toMatchObject({ id: id('a'), position: 1, selected: true, verdict: 'good', ready: true });
  });

  it('is tolerant: an image that is not an object, or has no usable id, is dropped; unknown fields are ignored', () => {
    const g = gallery([dto({ extra: 1 }), null, 'x', { id: 7 }, dto({ id: '' })]);
    expect(g.images).toHaveLength(1);
  });

  it('survives a payload that is not a gallery at all', () => {
    expect(parseGallery(null).images).toEqual([]);
    expect(parseGallery({ images: 'no' }).images).toEqual([]);
    expect(parseGallery({}).set.recommendedMax).toBeGreaterThan(0);
  });

  it('an image without a normalized rendition cannot be selected (ready is false), whatever it says', () => {
    const g = gallery([dto({ normalized: null, selected: true, position: 1 })]);
    expect(g.images[0]!.ready).toBe(false);
  });

  it('an unknown verdict reads as "check" and an unknown rights state as "not checked"', () => {
    const g = gallery([dto({ quality: { verdict: 'WEIRD', reasons: [], checks: {} }, rights: { state: 'MAYBE' } })]);
    expect(g.images[0]!.verdict).toBe('check');
    expect(g.images[0]!.rights.state).toBe('NOT_CHECKED');
  });

  it('keeps who rejected an image and why; the agent is not a person', () => {
    const g = gallery([
      dto({
        id: id('b'),
        selected: false,
        position: null,
        decision: 'REJECTED',
        rejectedBy: 'AGENT',
        rejectReason: 'IMG_WATERMARK',
      }),
      dto({
        id: id('c'),
        selected: false,
        position: null,
        decision: 'REJECTED',
        rejectedBy: 'ana@example.com',
        rejectReason: 'DUPLICATE',
      }),
    ]);
    expect(g.images[0]).toMatchObject({ rejected: true, rejectedByAgent: true, rejectReason: 'IMG_WATERMARK' });
    expect(g.images[1]).toMatchObject({ rejected: true, rejectedByAgent: false, rejectedBy: 'ana@example.com' });
  });

  it('the image URLs are built from the product and image ids, never from a path the server sent', () => {
    expect(variantUrl('7891234567895', id('a'), 'thumb')).toBe(
      `/api/products/7891234567895/images/${id('a')}/file/thumb`
    );
    expect(variantUrl('7891234567895', id('a'), 'original')).toMatch(/\/file\/original$/);
    expect(variantUrl('78 91/../x', id('a'), 'thumb')).toBe(
      `/api/products/78%2091%2F..%2Fx/images/${id('a')}/file/thumb`
    );
  });
});

describe('shelves: publishing order, candidates, rejected', () => {
  const g = gallery([
    dto({ id: id('b'), position: 2 }),
    dto({ id: id('a'), position: 1 }),
    dto({ id: id('c'), selected: false, position: null }),
    dto({
      id: id('d'),
      selected: false,
      position: null,
      decision: 'REJECTED',
      rejectedBy: 'AGENT',
      rejectReason: 'IMG_LOW_RESOLUTION',
    }),
    dto({ id: id('e'), selected: false, position: null, normalized: null, status: 'PROCESSING', origin: 'UPLOADED' }),
  ]);

  it('orders the selected images by position, and lists candidates and rejected apart', () => {
    const s = shelves(g.images);
    expect(s.selected.map((i) => i.id)).toEqual([id('a'), id('b')]);
    expect(s.candidates.map((i) => i.id)).toEqual([id('c'), id('e')]);
    expect(s.rejected.map((i) => i.id)).toEqual([id('d')]);
  });

  it('a selected image is never listed as a candidate or rejected', () => {
    const s = shelves(g.images);
    const all = [...s.selected, ...s.candidates, ...s.rejected].map((i) => i.id);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(5);
  });
});

describe('what the gallery is in right now', () => {
  it('has no images at all: empty', () => {
    expect(galleryStatus(gallery([]))).toBe('empty');
  });
  it('is being scored while the set says so or an image is processing', () => {
    expect(galleryStatus(gallery([dto()], { processing: true }))).toBe('processing');
    expect(
      galleryStatus(gallery([dto({ status: 'PROCESSING', normalized: null, selected: false, position: null })]))
    ).toBe('processing');
  });
  it('has only rejected images: allRejected', () => {
    const g = gallery([dto({ selected: false, position: null, decision: 'REJECTED', rejectedBy: 'AGENT' })]);
    expect(galleryStatus(g)).toBe('allRejected');
  });
  it('otherwise is ready', () => {
    expect(galleryStatus(gallery([dto()]))).toBe('ready');
  });
});

describe('consistency (the "visually similar" score)', () => {
  it('has three tones and no score for a set that cannot be compared', () => {
    expect(consistencyLevel(86)).toBe('good');
    expect(consistencyLevel(70)).toBe('check');
    expect(consistencyLevel(40)).toBe('poor');
    expect(consistencyLevel(null)).toBeNull();
  });

  it('names the outliers of the publishing order with their position and reason', () => {
    const g = gallery([
      dto({ id: id('a'), position: 1 }),
      dto({ id: id('b'), position: 2, consistency: { outlier: true, reason: 'BACKGROUND' } }),
      dto({ id: id('c'), position: 3, consistency: { outlier: true, reason: 'FRAMING' } }),
      dto({ id: id('d'), selected: false, position: null, consistency: { outlier: true, reason: 'LIGHTING' } }),
    ]);
    expect(outlierSummary(shelves(g.images).selected)).toEqual([
      { id: id('b'), position: 2, reason: 'BACKGROUND' },
      { id: id('c'), position: 3, reason: 'FRAMING' },
    ]);
  });
});

describe('one composite verdict per tile (Miller)', () => {
  const image = (over: Record<string, unknown>): GalleryImage => gallery([dto(over)]).images[0]!;

  it('a good image is good', () => {
    expect(tileVerdict(image({}))).toEqual({ tone: 'good', reason: null });
  });
  it('a good image that differs from the rest is "check", with the reason of the difference', () => {
    expect(tileVerdict(image({ consistency: { outlier: true, reason: 'BACKGROUND' } }))).toEqual({
      tone: 'check',
      reason: 'outlier.BACKGROUND',
    });
  });
  it('a poor image stays poor with its first reason', () => {
    expect(tileVerdict(image({ quality: { verdict: 'POOR', reasons: ['IMG_WATERMARK'], checks: {} } }))).toEqual({
      tone: 'poor',
      reason: 'IMG_WATERMARK',
    });
  });
  it('a check image carries its first reason', () => {
    expect(tileVerdict(image({ quality: { verdict: 'CHECK', reasons: ['IMG_FRAMING'], checks: {} } }))).toEqual({
      tone: 'check',
      reason: 'IMG_FRAMING',
    });
  });
});

describe('the quality checks, one row each', () => {
  it('formats the measured value with its unit and level', () => {
    const g = gallery([dto()]);
    const rows = Object.fromEntries(checkDisplay(g.images[0]!).map((row) => [row.key, row]));
    expect(rows.resolution).toMatchObject({ level: 'pass', value: '1600 px' });
    expect(rows.framing).toMatchObject({ level: 'pass', value: '78%' });
    expect(rows.background).toMatchObject({ level: 'pass', valueKey: 'UNIFORM' });
    expect(rows.angle).toMatchObject({ level: 'pass', valueKey: 'front' });
    expect(Object.keys(rows)).toEqual(['resolution', 'background', 'watermark', 'framing', 'angle', 'sharpness']);
  });

  it('shows a dash for a check that was not measured', () => {
    const g = gallery([
      dto({ quality: { verdict: 'CHECK', reasons: [], checks: { resolution: { value: null, level: 'warn' } } } }),
    ]);
    const rows = Object.fromEntries(checkDisplay(g.images[0]!).map((row) => [row.key, row]));
    expect(rows.resolution).toMatchObject({ level: 'warn', value: null });
    expect(rows.sharpness!.level).toBe('warn');
  });

  it('turns the stored treatments into the short list the reviewer reads', () => {
    expect(treatmentKeys(['CROP', 'bg_normalize', 'SQUARE', 'exif_transpose', 'mystery'])).toEqual([
      'crop',
      'background',
      'square',
      'rotate',
    ]);
    expect(treatmentKeys([])).toEqual([]);
  });
});

describe('reject and restore need a reason', () => {
  it('offers the six reasons of the server, in the order of the design', () => {
    expect(REJECT_REASONS).toEqual([
      'WATERMARK',
      'LOW_RESOLUTION',
      'WRONG_PRODUCT',
      'POOR_BACKGROUND_OR_CROP',
      'DUPLICATE',
      'OTHER',
    ]);
  });
  it('wants one of them, and a note for "Other"', () => {
    expect(rejectProblem({ reasonCode: null, note: '' })).toBe('REASON');
    expect(rejectProblem({ reasonCode: 'DUPLICATE', note: '' })).toBeNull();
    expect(rejectProblem({ reasonCode: 'OTHER', note: '   ' })).toBe('NOTE');
    expect(rejectProblem({ reasonCode: 'OTHER', note: 'Shows a different colour' })).toBeNull();
    expect(rejectProblem({ reasonCode: 'NOPE' as never, note: '' })).toBe('REASON');
  });
  it('wants a reason to restore, too', () => {
    expect(restoreProblem('')).toBe('REASON');
    expect(restoreProblem('   ')).toBe('REASON');
    expect(restoreProblem('The watermark is part of the product')).toBeNull();
  });
});

describe('saving the order', () => {
  it('sends the order, whether it confirms, and the event the page last saw', () => {
    expect(setRequestBody(['b', 'a'], ['a', 'b', 'c'], { confirm: false, expectedEventId: '41' })).toEqual({
      items: [
        { id: 'b', selected: true, position: 1 },
        { id: 'a', selected: true, position: 2 },
        { id: 'c', selected: false, position: null },
      ],
      confirm: false,
      expectedEventId: '41',
    });
    expect(setRequestBody([], [], { confirm: true, expectedEventId: null }).expectedEventId).toBeNull();
  });

  it('a 409 keeps the local order (draft) and asks what to do; other failures are errors', () => {
    const conflict = new ConflictError('stale', 'IMAGE_SET_STALE', {
      by: null,
      at: null,
      changes: [],
      latestEventId: '44',
    });
    expect(classifySaveFailure(conflict)).toEqual({ kind: 'conflict', conflict: conflict.conflict });
    expect(classifySaveFailure(new ApiError('nope', 400, 'IMAGE_SET_INVALID'))).toEqual({
      kind: 'error',
      message: 'nope',
      code: 'IMAGE_SET_INVALID',
    });
    expect(classifySaveFailure(new TypeError('Failed to fetch')).kind).toBe('error');
  });
});

describe('the conflict dialog of a set save', () => {
  it('shows ids by their first four characters and names the field, instead of two walls of 32-character ids', () => {
    const a = 'a1b2c3d4'.repeat(4);
    const b = 'e5f6a7b8'.repeat(4);
    const conflict = {
      by: 'ana',
      at: null,
      latestEventId: '9',
      changes: [{ field: 'images.set', label: null, before: `${a},${b}`, after: b }],
    };
    const shown = readableConflict(conflict, 'Publishing order', 'nothing selected');
    expect(shown.changes[0]).toEqual({
      field: 'images.set',
      label: 'Publishing order',
      before: 'a1b2 › e5f6',
      after: 'e5f6',
    });
    expect(shown.latestEventId).toBe('9');
  });
  it('says so when the order was empty, and leaves other changes alone', () => {
    const other = { field: 'attribute:color', label: 'Color', before: 'A', after: 'B' };
    const shown = readableConflict(
      {
        by: null,
        at: null,
        latestEventId: null,
        changes: [{ field: 'images.set', label: null, before: null, after: '' }, other],
      },
      'Publishing order',
      'nothing selected'
    );
    expect(shown.changes[0]).toMatchObject({ before: null, after: 'nothing selected' });
    expect(shown.changes[1]).toBe(other);
  });
});
