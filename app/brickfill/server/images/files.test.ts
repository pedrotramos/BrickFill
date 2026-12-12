import { describe, expect, it } from 'vitest';
import { imageFileHeaders, resolveVariant, type VariantRow } from './files';

const EAN = '7891234567895';
const ID = 'a'.repeat(32);
const base = `images/${EAN}/${ID}`;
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
    const manual = `manual/${EAN}/images/${'c'.repeat(64)}.png`;
    expect(resolveVariant({ ...row, original_path: manual }, 'original')).toEqual({
      path: manual,
      contentType: 'image/png',
    });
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
