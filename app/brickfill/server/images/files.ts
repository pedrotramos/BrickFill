import { isVariant, type Variant } from './model';

/** What the file route needs to read a stored file: the path is relative to the Volume root it belongs to. */
export interface ImageFiles {
  read(path: string): Promise<Buffer | undefined>;
}

/** The columns of `enrichment.product_image` that say where the files are. */
export interface VariantRow {
  format: string | null;
  sha256: string | null;
  original_path: string | null;
  normalized_path: string | null;
  preview_path: string | null;
  thumb_path: string | null;
}

export interface ResolvedFile {
  path: string;
  contentType: string;
}

const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
const FORMAT_OF = { jpg: 'JPEG', png: 'PNG', webp: 'WEBP' } as const;
type Extension = keyof typeof TYPES;

const COLUMN: Record<Variant, keyof VariantRow> = {
  thumb: 'thumb_path',
  preview: 'preview_path',
  normalized: 'normalized_path',
  original: 'original_path',
};

/** The product and the image the request asked for: a stored path must name exactly these. */
export interface VariantBinding {
  ean: string;
  imageId: string;
}

const FILE: Record<Variant, RegExp> = {
  thumb: /^thumb\.(jpg|webp)$/,
  preview: /^preview\.(jpg|webp)$/,
  normalized: /^normalized\.(jpg|webp)$/,
  original: /^original\.(jpg|png|webp)$/,
};
const MANUAL_FILE = /^([0-9a-f]{64})\.(jpg|png|webp)$/;
const EAN = /^\d{8,14}$/;
const IMAGE_ID = /^[0-9a-f]{32}$/;

/**
 * The file of a variant, from the row alone. The stored path must be exactly what the images job writes for THIS product
 * and THIS image (`images/<ean>/<image id>/<file of the variant>`, or for an original still where an upload put it
 * `manual/<ean>/images/<sha256 starting with the image id>.<ext>`): a row whose path names another product or another image
 * serves nothing. The variant name must be in the closed list; the content type is fixed by the file's extension (and, for
 * the original, by the stored format).
 */
export function resolveVariant(row: VariantRow, variant: string, binding: VariantBinding): ResolvedFile | null {
  if (!isVariant(variant) || !EAN.test(binding.ean) || !IMAGE_ID.test(binding.imageId)) return null;
  const path = row[COLUMN[variant]];
  if (typeof path !== 'string') return null;
  const parts = path.split('/');
  let extension: Extension | undefined;
  if (parts.length === 4 && parts[0] === 'images' && parts[1] === binding.ean && parts[2] === binding.imageId) {
    extension = FILE[variant].exec(parts[3]!)?.[1] as Extension | undefined;
  } else if (
    variant === 'original' &&
    parts.length === 4 &&
    parts[0] === 'manual' &&
    parts[1] === binding.ean &&
    parts[2] === 'images'
  ) {
    const manual = MANUAL_FILE.exec(parts[3]!);
    if (manual && manual[1]!.startsWith(binding.imageId)) extension = manual[2] as Extension;
  }
  if (!extension) return null;
  if (variant === 'original') {
    const format = (row.format ?? '').toUpperCase().replace('JPG', 'JPEG');
    if (format !== FORMAT_OF[extension]) return null;
  }
  return { path, contentType: TYPES[extension] };
}

/** Headers of a served image: fixed type, no sniffing, sandboxed, private, immutable, content-addressed. */
export function imageFileHeaders(file: ResolvedFile, sha256: string, length: number): Record<string, string> {
  const name = file.path.slice(file.path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
  return {
    'Content-Type': file.contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox',
    'Cache-Control': 'private, max-age=31536000, immutable',
    ETag: `"${sha256}-${name}"`,
    'Content-Length': String(length),
    'Content-Disposition': 'inline',
  };
}
