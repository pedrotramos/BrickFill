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

/** What the images job writes (images/<ean>/<image id>/<file>) and the upload route puts on the manual Volume. */
const JOB_LAYOUT = {
  thumb: /^images\/\d{8,14}\/[0-9a-f]{32}\/thumb\.(jpg|webp)$/,
  preview: /^images\/\d{8,14}\/[0-9a-f]{32}\/preview\.(jpg|webp)$/,
  normalized: /^images\/\d{8,14}\/[0-9a-f]{32}\/normalized\.(jpg|webp)$/,
  original: /^images\/\d{8,14}\/[0-9a-f]{32}\/original\.(jpg|png|webp)$/,
} as const;
const MANUAL_ORIGINAL = /^manual\/\d{8,14}\/images\/[0-9a-f]{64}\.(jpg|png|webp)$/;

/**
 * The file of a variant, from the row alone: the variant name must be in the closed list, the stored path must be
 * exactly the layout the job (or the upload route) writes for that variant, and the content type is fixed by the file's
 * extension (and, for the original, by the stored format). A path that is not that layout serves nothing.
 */
export function resolveVariant(row: VariantRow, variant: string): ResolvedFile | null {
  if (!isVariant(variant)) return null;
  const path = row[COLUMN[variant]];
  if (typeof path !== 'string') return null;
  const match = JOB_LAYOUT[variant].exec(path) ?? (variant === 'original' ? MANUAL_ORIGINAL.exec(path) : null);
  if (!match) return null;
  const extension = match[1] as Extension;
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
