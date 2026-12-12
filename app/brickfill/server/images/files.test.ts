import { describe, expect, it } from 'vitest';
import { imageFileHeaders, resolveVariant as resolveBound, type VariantRow } from './files';

const EAN = '7891234567895';
const ID = 'a'.repeat(32);
const base = `images/${EAN}/${ID}`;
const resolveVariant = (r: VariantRow, variant: string, binding = { ean: EAN, imageId: ID }) =>
  resolveBound(r, variant, binding);
const row: VariantRow = {
  format: 'PNG',
  sha256: 'b'.repeat(64),
  original_path: `${base}/original.png`,
  normalized_path: `${base}/normalized.jpg`,
  preview_path: `${base}/preview.jpg`,
  thumb_path: `${base}/thumb.jpg`,
};

describe('resolveVariant: the path comes from the row, the content type from what was stored', () => {
  it('serves each rendition with a fixed image content type', () => {
    expect(resolveVariant(row, 'thumb')).toEqual({ path: `${base}/thumb.jpg`, contentType: 'image/jpeg' });
    expect(resolveVariant(row, 'preview')).toEqual({ path: `${base}/preview.jpg`, contentType: 'image/jpeg' });
    expect(resolveVariant(row, 'normalized')).toEqual({ path: `${base}/normalized.jpg`, contentType: 'image/jpeg' });
    expect(resolveVariant({ ...row, normalized_path: `${base}/normalized.webp` }, 'normalized')?.contentType).toBe(
      'image/webp'
    );
  });
  it('serves the original with the content type of its stored format', () => {
    expect(resolveVariant(row, 'original')).toEqual({ path: `${base}/original.png`, contentType: 'image/png' });
    expect(
      resolveVariant({ ...row, format: 'JPEG', original_path: `${base}/original.jpg` }, 'original')?.contentType
    ).toBe('image/jpeg');
    expect(
      resolveVariant({ ...row, format: 'WEBP', original_path: `${base}/original.webp` }, 'original')?.contentType
    ).toBe('image/webp');
  });
  it('has nothing to serve when the row has no such file', () => {
    expect(resolveVariant({ ...row, normalized_path: null }, 'normalized')).toBeNull();
    expect(resolveVariant({ ...row, thumb_path: null }, 'thumb')).toBeNull();
  });
  it('never serves a variant name that is not in the closed list', () => {
    for (const variant of ['../original', 'ORIGINAL', 'original.png', '', 'thumb/../../x', 'raw']) {
      expect(resolveVariant(row, variant), variant).toBeNull();
    }
  });
  it('refuses a stored path that is not the layout the job writes (a poisoned row serves nothing)', () => {
    for (const path of [
      `../${base}/thumb.jpg`,
      `${base}/../../../etc/passwd`,
      `/${base}/thumb.jpg`,
      `images/${EAN}/${ID}/thumb.svg`,
      `images/${EAN}/${ID}/thumb.jpg/`,
      `images/${EAN}/${ID}//thumb.jpg`,
      `images/${EAN}/${ID}/thumb.jpg\0.png`,
      `images/${EAN}/short/thumb.jpg`,
      `${EAN}/${ID}/thumb.jpg`,
      `https://example.com/thumb.jpg`,
      `manual/${EAN}/other/${'c'.repeat(64)}.png`,
    ]) {
      expect(resolveVariant({ ...row, thumb_path: path }, 'thumb'), path).toBeNull();
    }
  });
  it('accepts the manual upload layout for an original that is still where the app put it', () => {
    const manual = `manual/${EAN}/images/${ID}${'c'.repeat(32)}.png`;
    expect(resolveVariant({ ...row, original_path: manual }, 'original')).toEqual({
      path: manual,
      contentType: 'image/png',
    });
  });
});

describe('resolveVariant is bound to the product and image that were asked for', () => {
  const OTHER_EAN = '4006381333931';
  const OTHER_ID = 'b'.repeat(32);
  const variants = [
    ['thumb', 'thumb_path', 'thumb.jpg'],
    ['preview', 'preview_path', 'preview.jpg'],
    ['normalized', 'normalized_path', 'normalized.jpg'],
    ['original', 'original_path', 'original.png'],
  ] as const;

  it.each(variants)('a poisoned %s path of another product serves nothing', (variant, column, file) => {
    const poisoned = { ...row, [column]: `images/${OTHER_EAN}/${ID}/${file}` };
    expect(resolveVariant(poisoned, variant)).toBeNull();
  });

  it.each(variants)('a %s path with the right product and another image id serves nothing', (variant, column, file) => {
    const poisoned = { ...row, [column]: `images/${EAN}/${OTHER_ID}/${file}` };
    expect(resolveVariant(poisoned, variant)).toBeNull();
  });

  it('a valid job-layout path of another product and image is refused even when both segments differ', () => {
    expect(resolveVariant({ ...row, thumb_path: `images/${OTHER_EAN}/${OTHER_ID}/thumb.jpg` }, 'thumb')).toBeNull();
  });

  it('serves when the segments are exactly the requested ones, and refuses when the request names other ones', () => {
    expect(resolveVariant(row, 'thumb')?.path).toBe(`${base}/thumb.jpg`);
    expect(resolveVariant(row, 'thumb', { ean: OTHER_EAN, imageId: ID })).toBeNull();
    expect(resolveVariant(row, 'thumb', { ean: EAN, imageId: OTHER_ID })).toBeNull();
  });

  it('refuses encoded or case-changed segments and a manual original of another image', () => {
    for (const path of [
      `images/${EAN}/${ID.toUpperCase()}/thumb.jpg`,
      `images/%37${EAN.slice(1)}/${ID}/thumb.jpg`,
      `images/${EAN}/${ID.slice(0, 31)}%61/thumb.jpg`,
      `images/${EAN}%2f${ID}/thumb.jpg`,
    ]) {
      expect(resolveVariant({ ...row, thumb_path: path }, 'thumb'), path).toBeNull();
    }
    expect(
      resolveVariant({ ...row, original_path: `manual/${EAN}/images/${OTHER_ID}${'c'.repeat(32)}.png` }, 'original')
    ).toBeNull();
    expect(
      resolveVariant({ ...row, original_path: `manual/${OTHER_EAN}/images/${ID}${'c'.repeat(32)}.png` }, 'original')
    ).toBeNull();
  });
});

describe('imageFileHeaders', () => {
  it('is nosniff, sandboxed, private, immutable and content-addressed (the ETag is the hash and the rendition)', () => {
    const headers = imageFileHeaders({ path: `${base}/thumb.jpg`, contentType: 'image/jpeg' }, 'b'.repeat(64), 123);
    expect(headers).toEqual({
      'Content-Type': 'image/jpeg',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cache-Control': 'private, max-age=31536000, immutable',
      ETag: `"${'b'.repeat(64)}-thumb"`,
      'Content-Length': '123',
      'Content-Disposition': 'inline',
    });
  });
  it('keeps the ETag of each rendition distinct from the original (same hash, different bytes)', () => {
    const original = imageFileHeaders({ path: `${base}/original.png`, contentType: 'image/png' }, 'b'.repeat(64), 1);
    const thumb = imageFileHeaders({ path: `${base}/thumb.jpg`, contentType: 'image/jpeg' }, 'b'.repeat(64), 1);
    expect(original.ETag).not.toBe(thumb.ETag);
  });
});
